"""Own events, timers, and safe lifecycle; related: climate.py, actuator.py, storage.py, thermal_model.py."""

import asyncio
from collections.abc import Callable
from copy import deepcopy
from dataclasses import dataclass, replace
from datetime import UTC, datetime, time as ClockTime, timedelta
import logging
from math import exp, isfinite
import time
from zoneinfo import ZoneInfo

from .actuator import SwitchActuator
from .const import (
    CLIMATE_OFF_TEMPERATURE, CLIMATE_ON_TEMPERATURE,
    CONF_HEATER, CONF_MODE, CONF_OCCUPANCY_DWELL, CONF_OUTDOOR_TEMPERATURE_SENSOR, CONF_ROOMS, CONF_SCHEDULE,
    CONF_TEMPERATURE_SENSOR, CONF_ZONES, DEFAULT_OCCUPANCY_DWELL_MINUTES, MAX_OCCUPANCY_DWELL_MINUTES,
    LATE_HEATER_ON, LATE_ON_LIMIT, ROOM_SET_CHANGED,
    MIN_PEAK_OBSERVATION_HOURS, MAX_PEAK_OBSERVATION_HOURS,
    MODE_MULTI_ZONE_INTEGRATED, DEFAULT_PREDICTION_MODE,
    HEATER_UNAVAILABLE_DELAY, HEATER_UNAVAILABLE_GRACE, PREDICTION_MODES, OFF_MODELS,
)
from .controller import Decision, Settings, ThermostatController, temperature_celsius
from .curve_learning import CurveCycle, CurveStandards, CurveTracker, BUCKET_SECONDS
from .curve_storage import CurveStore
from .history import ThermalObservation
from .rooms import Room, RoomAggregator, decode_rooms
from .storage import RuntimeStore, ThermalLearningStore
from .thermal_model import ThermalLearningModel
from .peak_prediction import ForecastCalibration, HYBRID_VERSION, duration_support, forecast as residual_forecast
from .schedule import (
    MAX_PREHEAT_LEAD_MINUTES, MIN_SCHEDULE_RUNTIME_SAMPLES, active_slot, decode_slots,
    format_slots, next_slot, preheat_lead_minutes,
)

_LOGGER = logging.getLogger(__name__)


@dataclass(frozen=True)
class PredictiveStop:
    """Keep the original OFF decision through delayed actuator confirmation."""

    cycle_id: str
    target: float
    forecast: dict
    sunrise_saving: bool



def configured_rooms(entry) -> tuple[Room, ...]:
    """Standalone option rooms; empty keeps the single data sensor (integrated mode never uses rooms)."""
    if entry.data.get(CONF_MODE) == MODE_MULTI_ZONE_INTEGRATED:
        return ()
    try:
        return decode_rooms(entry.options.get(CONF_ROOMS))
    except ValueError:
        _LOGGER.warning("Ignoring invalid room option; using the single temperature sensor")
        return ()


def configured_occupancy_dwell(entry) -> float:
    """Occupancy dwell in seconds from options; missing or invalid values use the default."""
    value = entry.options.get(CONF_OCCUPANCY_DWELL, DEFAULT_OCCUPANCY_DWELL_MINUTES)
    if (isinstance(value, bool) or not isinstance(value, (int, float)) or not isfinite(value)
            or not 0 <= value <= MAX_OCCUPANCY_DWELL_MINUTES):
        value = DEFAULT_OCCUPANCY_DWELL_MINUTES
    return float(value) * 60


def climate_setpoint(state, heating: bool) -> float:
    """Pick an ON/OFF setpoint clamped to the climate entity's own limits."""
    attrs = getattr(state, "attributes", {}) or {}
    low = attrs.get("min_temp")
    high = attrs.get("max_temp")
    value = CLIMATE_ON_TEMPERATURE if heating else CLIMATE_OFF_TEMPERATURE
    if isinstance(high, (int, float)):
        value = min(value, float(high))
    if isinstance(low, (int, float)):
        value = max(value, float(low))
    return value


def climate_band_valid(state) -> bool:
    """The entity's limits must leave room between the ON and OFF setpoints.

    Some boiler controllers swap the setpoint meaning with their operating mode
    (e.g. SiHAS BCM switches to a 30-60C hot-water setpoint while away). Such a
    band cannot express room heating, so the heater is treated as unavailable
    and no setpoint is written.
    """
    return climate_setpoint(state, True) - climate_setpoint(state, False) >= 2.0


def climate_heater_state(state) -> bool | None:
    """ON when the setpoint sits above the ON/OFF midpoint; OFF when powered off."""
    if state.state in ("unavailable", "unknown"):
        return None
    if state.state == "off":
        return False
    if not climate_band_valid(state):
        return None
    target = state.attributes.get("temperature")
    if not isinstance(target, (int, float)):
        return None
    midpoint = (climate_setpoint(state, True) + climate_setpoint(state, False)) / 2
    return float(target) >= midpoint


class HeatingRuntime:
    """Run one standalone thermostat on HA's event loop with one actuator owner."""

    def __init__(self, hass, entry, settings: Settings) -> None:
        self.hass, self.entry = hass, entry
        self.heaters = (
            tuple(zone[CONF_HEATER] for zone in entry.data.get(CONF_ZONES, []))
            if entry.data.get(CONF_MODE) == MODE_MULTI_ZONE_INTEGRATED
            else (entry.data[CONF_HEATER],)
        )
        self.heater = self.heaters[0]
        self._heater_states: dict[str, bool | None] = {
            entity_id: None for entity_id in self.heaters
        }
        self._heater_unavailable_started: float | None = None
        # Heaters whose entity briefly went unavailable/unknown keep their last known
        # state here until it returns or the grace expires. Related: _heater_hold_expired.
        self.heater_hold_seconds = HEATER_UNAVAILABLE_GRACE
        self._heater_hold: dict[str, asyncio.TimerHandle] = {}
        self._stop_unsub: Callable[[], None] | None = None
        # Extended after each confirmed ON→OFF edge: configured minimum is a
        # floor, while a long floor-heating run gets twice its runtime to coast.
        self._minimum_off_until: float | None = None
        self.sensor = entry.data[CONF_TEMPERATURE_SENSOR]
        self.temperature_last_reported = None
        # Optional rooms replace the single sensor as the measured temperature; related: rooms.py.
        self.rooms = configured_rooms(entry)
        self.room_aggregator: RoomAggregator | None = None
        self.occupancy_dwell = configured_occupancy_dwell(entry)
        options = entry.options
        self.outdoor_sensor = options.get(CONF_OUTDOOR_TEMPERATURE_SENSOR)
        # Subscribe only to supported outdoor input; ignore retired pipe options.
        # Related: config_flow.py, __init__.py, history.py.
        self._optional_sensors = {
            entity_id for entity_id in (
                self.outdoor_sensor,
            ) if entity_id
        }
        self._optional_reported_at: dict[str, float | None] = {
            entity_id: None for entity_id in self._optional_sensors
        }
        self.controller = ThermostatController(settings)
        self.peak_observation_seconds = settings.peak_observation_hours * 3600
        self.observation = ThermalObservation(
            max_report_gap=settings.sensor_timeout,
            max_peak_wait_seconds=self.peak_observation_seconds,
        )
        self.store = RuntimeStore(hass, entry.entry_id)
        self.learning_store = ThermalLearningStore(hass, entry.entry_id)
        self.thermal_model = ThermalLearningModel()
        self._off_calibration = ForecastCalibration()
        self.preset = "home"
        self.prediction_mode = DEFAULT_PREDICTION_MODE
        self.sunrise_enabled = False
        self.sunrise_start = self.sunrise_end = ClockTime()
        self._sunrise_active = False
        # Daily target slots from options; enable state and boundaries persist in RuntimeStore.
        # Related: schedule.py, switch.py, config_flow.py, climate.py.
        try:
            self.schedule_slots = decode_slots(options.get(CONF_SCHEDULE))
        except ValueError:
            _LOGGER.warning("Ignoring invalid heating schedule option")
            self.schedule_slots = ()
        self.schedule_enabled = False
        self._schedule_last_fire: float | None = None
        self.schedule_override_until: float | None = None
        self.schedule_preheat: dict | None = None
        self._schedule_off_target: float | None = None
        self._predictive_stop: PredictiveStop | None = None
        self._sunrise_coast = False
        self.start_prediction = {"status": "insufficient_data", "predicted_minimum": None}
        self.heating_prediction_info = {"model": None}
        # Curve observation is separate from the existing thermal model and actuator.
        # Related: curve_learning.py, curve_storage.py, select.py.
        self.curve_tracker = CurveTracker(self.peak_observation_seconds)
        self.curve_store = (
            CurveStore(hass, entry.entry_id, settings.peak_observation_hours * 60)
            if callable(getattr(getattr(hass, "config", None), "path", None)) else None
        )
        self._curve_tasks: set[asyncio.Task] = set()
        self._curve_cleanup_at = 0.0
        self.curve_fallback_reason: str | None = None
        self._curve_storage_failed = False
        self._off_predictions: dict = {}
        self._off_peak_deadlines: dict = {}
        self.last_peak_comparison: dict | None = None
        self.last_cooling_prediction: dict | None = None
        # Correct repeatable model under/over-prediction without allowing an unbounded shift.
        self.prediction_bias = {"curve": 0.0, "existing": 0.0}
        # Keep recent confirmed Peak errors as the empirical prediction-quality signal.
        # Related: storage.py, climate.py, frontend/panel.js.
        self.prediction_errors = {"curve": [], "existing": []}
        # Keep the new predictor's validation separate from legacy errors; related: storage.py, peak_prediction.py.
        self.additive_feedback = {"bias": 0.0, "errors": []}
        self.hybrid_feedback = {"bias": 0.0, "errors": []}
        self._off_peak_forecast = None
        # Retain confirmed OFF diagnostics after control forecasts expire; related: sensor.py, storage.py.
        self._off_prediction_confidences: dict = {}
        self.last_off_prediction: dict | None = None
        self._off_diagnostic_at: float | None = None
        self.off_prediction: dict | None = None
        # The learned cutoff has one deadline for each active heating cycle.
        self._runtime_off_started_at: float | None = None
        self._runtime_off_planned_at: float | None = None
        self.runtime_off_plan: dict | None = None
        self._off_transition_pending = False
        # Stop and recover from our own ON command arriving late; related: actuator.py late_on.
        self._late_on_recovering = False
        self._late_on_resend = False
        self._late_on_count = 0
        self._late_on_counted: float | None = None
        self.actuator = SwitchActuator(
            self._send, self._queue_evaluate, self._fault, hass.loop.time
        )
        self.decision = Decision(False, "STARTUP")
        self.started = False
        self._closed = False
        self._timer = None
        self._queued = None
        self._start_lock = asyncio.Lock()
        self._learning_reset_lock = asyncio.Lock()
        self._learning_reset_pending = False
        self._learning_reset_in_progress = False
        self._unsubs: list[Callable[[], None]] = []
        self._listeners: set[Callable[[], None]] = set()

    async def async_start(self) -> None:
        """Serialize entity-triggered starts so shared state initializes once."""
        async with self._start_lock:
            await self._async_start_locked()

    async def _async_start_locked(self) -> None:
        """Restore intent, subscribe, and establish a new startup OFF baseline."""
        if self.started:
            return
        from homeassistant.core import callback

        data = await self.store.load(
            default_target=self.controller.settings.home_temperature,
            home_temperature=self.controller.settings.home_temperature,
            away_temperature=self.controller.settings.away_temperature,
        )
        self.controller = ThermostatController(self.controller.settings)
        self.observation = ThermalObservation(
            max_report_gap=self.controller.settings.sensor_timeout,
            max_peak_wait_seconds=self.peak_observation_seconds,
        )
        self.thermal_model = ThermalLearningModel()
        try:
            learned = await self.learning_store.load()
            if learned is not None:
                self.thermal_model = ThermalLearningModel.from_snapshot(learned)
        except Exception as err:
            _LOGGER.warning("Thermal model could not be restored (%s); restarting learning", type(err).__name__)
        self.controller.target, self.controller.mode = data["target"], data["mode"]
        self.preset = data["preset"]
        self.prediction_mode = data["prediction_mode"]
        self.sunrise_enabled = data["sunrise_enabled"]
        self.sunrise_start = ClockTime.fromisoformat(data["sunrise_start"])
        self.sunrise_end = ClockTime.fromisoformat(data["sunrise_end"])
        # A changed slot list invalidates remembered boundaries and any manual override.
        same_slots = data.get("schedule_signature") == format_slots(self.schedule_slots)
        self.schedule_enabled = data.get("schedule_enabled") is True and bool(self.schedule_slots)
        self._schedule_last_fire = data.get("schedule_last_fire") if same_slots else None
        self.schedule_override_until = data.get("schedule_override_until") if same_slots else None
        self._schedule_off_target = None
        self._predictive_stop = None
        self._sunrise_coast = False
        self.curve_tracker = CurveTracker(self.peak_observation_seconds)
        self.curve_tracker.preset = self.preset
        self.last_peak_comparison = data.get("last_peak_comparison")
        self.last_cooling_prediction = data.get("last_cooling_prediction")
        self.prediction_bias = data["prediction_bias"]
        self.additive_feedback = data.get("additive_feedback", {"bias": 0.0, "errors": []})
        self.hybrid_feedback = data.get("hybrid_feedback", {"bias": 0.0, "errors": []})
        self.prediction_errors = data["prediction_errors"]
        self.last_off_prediction = data.get("last_off_prediction")
        self._off_diagnostic_at = None
        self._off_prediction_confidences = {}
        self._off_predictions = {}
        self._off_peak_deadlines = {}
        self._curve_storage_failed = False
        if self.curve_store is not None:
            try:
                await self.curve_store.open()
                await self.curve_store.cleanup()
                self._restore_control_feedback()
            except Exception as err:
                _LOGGER.error("Curve storage could not be opened (%s)", type(err).__name__)
                self._curve_storage_failed = True
                self.curve_store = None
        self.controller.faults = set(data["faults"])
        self._learning_reset_pending = data.get("learning_reset_pending", False)
        if self._learning_reset_pending:
            try:
                await self._finish_learning_reset()
            except Exception as err:
                _LOGGER.error("Could not resume learning reset (%s)", type(err).__name__)
        self._closed = False
        self.started = True
        now = self.hass.loop.time()
        self._curve_cleanup_at = now + 24 * 3600
        self.room_aggregator = None
        if self.rooms:
            self._seed_rooms(now)
        else:
            initial_sensor_state = self.hass.states.get(self.sensor)
            self.temperature_last_reported = getattr(initial_sensor_state, "last_reported", None)
        for entity_id in self._optional_sensors:
            self._optional_reported_at[entity_id] = (
                now if self._temperature(self.hass.states.get(entity_id)) is not None
                else None
            )

        @callback
        def event_filter(data):
            entity_id = data.get("entity_id")
            rooms = self.room_aggregator
            if rooms is not None and entity_id in rooms.entities:
                return True
            return entity_id in (
                *self.heaters, *self._optional_sensors,
                *((self.sensor,) if rooms is None else ()),
            )

        @callback
        def event_received(event):
            self._state_event(event.data)

        # Unchanged temperature reports must enter history immediately; related: history.py.
        self._unsubs.append(self.hass.bus.async_listen(
            "state_changed", event_received, event_filter=event_filter
        ))
        self._unsubs.append(self.hass.bus.async_listen(
            "state_reported", event_received,
            event_filter=event_filter,
        ))
        # The one-time stop listener removes itself when it fires, so it is tracked apart
        # from _unsubs and forgotten in _shutdown instead of being removed twice.
        self._stop_unsub = self.hass.bus.async_listen_once(
            "homeassistant_stop", self._shutdown
        )
        for entity_id in self.heaters:
            self._heater_states[entity_id] = self._switch_state(
                self.hass.states.get(entity_id)
            )
        observed = self._aggregate_heater_state()
        self.actuator.observe(observed, initial=True)
        confirmed_off_at = None
        if observed is False:
            # Resume the minimum-OFF clock from HA's restored switch timestamps.
            # Related: actuator.py, controller.py, tests/components/adaptive_floor_heating/test_runtime.py.
            off_timestamps = []
            for entity_id in self.heaters:
                state = self.hass.states.get(entity_id)
                changed = getattr(state, "last_changed", None)
                if self._switch_state(state) is not False or changed is None:
                    off_timestamps = []
                    break
                off_timestamps.append(changed.timestamp())
            if len(off_timestamps) == len(self.heaters):
                confirmed_off_at = max(off_timestamps)
                elapsed_off = max(
                    float(self.controller.settings.minimum_off_time),
                    time.time() - confirmed_off_at,
                    0.0,
                )
                self.actuator.changed_at = now - elapsed_off
        self.observation.seed_heater(observed)
        self.controller.startup_off_seen = observed is False
        if observed is None:
            self._mark_heater_unavailable(now)
        if len(self.heaters) > 1 and observed is not False:
            self.actuator.request(False, retry=True, force=True)
        initial_temperature = (
            self.room_aggregator.temperature if self.room_aggregator is not None
            else self._temperature(self.hass.states.get(self.sensor))
        )
        self.curve_tracker.seed(observed, initial_temperature, time.time(), confirmed_off_at=confirmed_off_at)
        self.controller.report_temperature(initial_temperature, self.hass.loop.time())
        self.evaluate()

    @staticmethod
    def _switch_state(state) -> bool | None:
        """Map a heater entity to ON/OFF; climate heaters use the setpoint band."""
        if state is None:
            return None
        if str(getattr(state, "entity_id", "")).startswith("climate."):
            return climate_heater_state(state)
        if state.state not in ("on", "off"):
            return None
        return state.state == "on"

    @staticmethod
    def _temperature(state) -> float | None:
        if state is None:
            return None
        return temperature_celsius(
            state.state, state.attributes.get("unit_of_measurement"),
            state.attributes.get("device_class"),
        )

    @staticmethod
    def _state_transiently_unknown(state) -> bool:
        """True for a missing/unavailable/unknown entity state, not for a known but unusable one."""
        return state is None or state.state in ("unavailable", "unknown")

    def _release_heater_hold(self, entity_id: str) -> bool:
        handle = self._heater_hold.pop(entity_id, None)
        if handle is None:
            return False
        handle.cancel()
        return True

    def _heater_hold_expired(self, entity_id: str) -> None:
        """The heater stayed unknown for the whole grace: run the normal unavailable handling."""
        if self._closed or self._heater_hold.pop(entity_id, None) is None:
            return
        _LOGGER.warning(
            "%s stayed unavailable for %.0f s; treating the heater as unavailable",
            entity_id, self.heater_hold_seconds,
        )
        self._state_event(
            {"entity_id": entity_id, "new_state": self.hass.states.get(entity_id)}, hold=False
        )

    def _clear_transient_actuation_fault(self) -> None:
        """A known heater state ends a transient fault, but not a late ON still being stopped."""
        if not self._late_on_recovering and self._late_on_count < LATE_ON_LIMIT:
            self.controller.faults.discard("actuation_fault")

    def _stop_late_on(self) -> None:
        """Turn OFF a heater that applied our abandoned ON; the mode stays as selected."""
        if self._late_on_counted != self.actuator.late_on_until:
            # Bounces and further heaters of the same abandoned command count once.
            self._late_on_counted = self.actuator.late_on_until
            self._late_on_count += 1
        _LOGGER.warning("%s turned on after its ON command was abandoned (%d of %d); sending OFF",
                        self.heater, self._late_on_count, LATE_ON_LIMIT)
        self._late_on_recovering = True
        self._fault("actuation_fault")
        self.actuator.request(False, retry=True, force=True)

    def _state_event(self, data, *, hold: bool = True) -> None:
        """Consume current observations synchronously before dispatching decisions."""
        if self._closed:
            return
        entity_id = data.get("entity_id")
        state = data.get("new_state")
        now = self.hass.loop.time()
        if entity_id in self._optional_sensors:
            self._optional_reported_at[entity_id] = (
                now if self._temperature(state) is not None else None
            )
            if entity_id == self.outdoor_sensor:
                wall_now = time.time()
                self.curve_tracker.report_cooling_outdoor(
                    wall_now, self._temperature(state), wall_now + self.controller.settings.sensor_timeout
                )
        rooms = self.room_aggregator
        if rooms is not None and entity_id in rooms.entities:
            if entity_id in rooms.occupancy_sensors:
                # Occupancy only reselects rooms; it is not a temperature report.
                rooms.report_occupancy(entity_id, getattr(state, "state", None), now)
                self._refresh_rooms(now)
            else:
                # Any fresh room sensor report is a report of the aggregate.
                rooms.report_sensor(entity_id, self._temperature(state), now)
                if self._temperature(state) is not None:
                    self.temperature_last_reported = getattr(state, "last_reported", None)
                self._consume_temperature(self._refresh_rooms(now), now)
        elif entity_id == self.sensor and rooms is None:
            self.temperature_last_reported = getattr(state, "last_reported", None)
            self._consume_temperature(self._temperature(state), now)
        else:
            if entity_id not in self._heater_states:
                self._notify()
                return
            # Ride out a brief unavailable/unknown blip on the last known state instead of
            # invalidating the learning cycle and sending commands the entity would drop.
            # Related: const.py HEATER_UNAVAILABLE_GRACE, evaluate().
            if (hold and self.heater_hold_seconds > 0 and self._state_transiently_unknown(state)
                    and self._heater_states[entity_id] is not None):
                if entity_id not in self._heater_hold:
                    _LOGGER.debug("%s is briefly unavailable; holding its last state", entity_id)
                    self._heater_hold[entity_id] = self.hass.loop.call_later(
                        self.heater_hold_seconds, self._heater_hold_expired, entity_id
                    )
                self._notify()
                return
            released = self._release_heater_hold(entity_id) and not self._state_transiently_unknown(state)
            if released:
                # A command that timed out during the blip is a transient fault as well.
                self._clear_transient_actuation_fault()
            was_pending = self.actuator.busy
            previous = self.actuator.observed
            on_started_at = self.actuator.changed_at if previous is True else None
            requested = self.actuator.pending
            observed = self._switch_state(state)
            previous_member = self._heater_states[entity_id]
            self._heater_states[entity_id] = observed
            aggregate = self._aggregate_heater_state()
            if aggregate is None and self._heater_unavailable_started is None:
                self._mark_heater_unavailable(now)
            elif aggregate is not None:
                self._heater_unavailable_started = None
                self.controller.faults.discard("heater_unavailable")
                # Recover a transient command fault only after the source switch reports
                # a known state again; related: actuator.py, controller.py.
                if previous_member is None:
                    self._clear_transient_actuation_fault()
            late_on = (observed is True and previous_member is not True and self.actuator.late_on
                       and not self._off_transition_pending)
            off_exhausted = self.actuator.off_exhausted
            external = self.actuator.observe(aggregate)
            if external:
                self._clear_runtime_off_schedule()
            if aggregate is False and previous_member is None and not self._late_on_recovering:
                # A restored OFF state after HA reconnect starts with no cooldown.
                # Related: controller.py, tests/components/adaptive_floor_heating/test_runtime.py.
                self.actuator.changed_at = now - self.controller.settings.minimum_off_time
                self._minimum_off_until = None
            if previous_member is not None and observed is not None and previous_member != observed:
                expected = self.actuator.pending
                external = external or expected is None or observed != expected
            if late_on:
                external = False
                self._stop_late_on()
            elif self._late_on_recovering and observed is True and (released or previous_member is None):
                # OFF attempts made while the entity was unavailable were dropped; related: evaluate().
                self._late_on_resend = True
            late_run = self._late_on_recovering
            if late_run and aggregate is False:
                self._late_on_recovering = self._late_on_resend = False
                # An OFF seen only after the attempts ran out keeps the fault.
                if not off_exhausted:
                    self._clear_transient_actuation_fault()
            elif aggregate is True and requested is True and not external:
                self._late_on_count = 0
            temperature = self.controller.temperature
            transitioning = len(self.heaters) > 1 and aggregate is None and was_pending
            if transitioning:
                return
            if aggregate is not None:
                if aggregate is not previous:
                    wall_now = time.time()
                    cycle = self.curve_tracker.cycle
                    predictive_stop = self._predictive_stop
                    self._predictive_stop = None
                    if (aggregate is not False or previous is not True or external
                            or cycle is None or (predictive_stop and predictive_stop.cycle_id != cycle.id)):
                        predictive_stop = None
                    sunrise_stop = predictive_stop if predictive_stop and predictive_stop.sunrise_saving else None
                    self._sunrise_coast = sunrise_stop is not None
                    if aggregate is False and previous is True and on_started_at is not None:
                        run_seconds = max(0.0, now - on_started_at)
                        off_seconds = max(self.controller.settings.minimum_off_time, 2 * run_seconds)
                        self._minimum_off_until = now + off_seconds
                    elif aggregate is True:
                        self._minimum_off_until = None
                        self.heating_prediction_info = {"model": None}
                    # Capture both models before the OFF edge clears the active ON trace.
                    # Related: off_response.py; preserve the forecast used by AUTO.
                    live_forecast = predictive_stop.forecast if predictive_stop else self.off_prediction or {}
                    if (aggregate is False and previous is True and not external and not late_run
                            and not self._learning_reset_pending):
                        try:
                            self._off_predictions = self._predict_both_off(now, live_forecast=live_forecast)
                        except Exception as err:
                            self._off_predictions = {}
                            self._off_prediction_confidences = {}
                            self._off_peak_deadlines = {}
                            self._off_peak_forecast = None
                            _LOGGER.warning("OFF comparison unavailable (%s)", type(err).__name__)
                        self._off_diagnostic_at = wall_now
                        self.last_off_prediction = {
                            "off_at": self._off_diagnostic_at, "predictions": dict(self._off_predictions),
                            "confidences": dict(self._off_prediction_confidences),
                            "comparison_counts": {
                                model: (0 if model == "curve" and live_forecast.get("off_learning_source") == "long_term"
                                        else self._prediction_confidence(self._feedback_model(model, self._off_peak_forecast))[1])
                                for model in self._off_predictions
                            },
                            "selected_model": "curve",
                            "runtime_sample_count": live_forecast.get("accepted_cycles"),
                            "runtime_curve_range": live_forecast.get("runtime_curve_range"),
                            "runtime_extrapolated": live_forecast.get("runtime_extrapolated"),
                        }
                        if sunrise_stop is not None:
                            self.last_off_prediction["sunrise_saving"] = True
                        if predictive_stop:
                            self.last_off_prediction["decision_target"] = predictive_stop.target
                            advance = live_forecast.get("advance_minutes")
                            if advance is not None:
                                self.last_off_prediction["advance_minutes"] = advance
                        if "outdoor_conditioned" in live_forecast:
                            self.last_off_prediction["outdoor_conditioned"] = live_forecast["outdoor_conditioned"]
                        if "curve" in self._off_predictions:
                            feedback_model = self._feedback_model("curve", self._off_peak_forecast)
                            self.last_off_prediction["off_model"] = "runtime" if feedback_model == "curve" else feedback_model
                            if live_forecast.get("off_learning_source") == "long_term":
                                self.last_off_prediction["off_model"] = live_forecast["off_model"]
                                self.last_off_prediction["off_learning_source"] = "long_term"
                        if self._off_peak_forecast is not None:
                            self.last_off_prediction["peak_forecast"] = dict(self._off_peak_forecast)
                            if predictive_stop:
                                self.last_off_prediction["decision_forecast"] = {
                                    "cycle_id": predictive_stop.cycle_id,
                                    "generated_at": live_forecast["generated_at"],
                                    "forecast": dict(self._off_peak_forecast),
                                }
                        # Freeze the shadow forecast at the same confirmed OFF; related: storage.py, curve_storage.py.
                        cycle = self.curve_tracker.cycle
                        if (self.last_off_prediction.get("off_model") == "hybrid"
                                and self.last_off_prediction.get("off_learning_source") != "long_term"
                                and self.curve_store is not None and cycle is not None
                                and temperature is not None and not cycle.invalid_reason):
                            wall_now = self._off_diagnostic_at
                            try:
                                summary_peak = self.curve_store.model.predict_hybrid_summary(
                                    temperature, (wall_now - cycle.started_at) / 60,
                                    cycle.outdoor_temperature, wall_now,
                                )
                                if summary_peak is not None:
                                    self.last_off_prediction["hybrid_summary_peak"] = summary_peak
                            except Exception as err:
                                _LOGGER.warning("Hybrid summary comparison unavailable (%s)", type(err).__name__)
                    elif aggregate is True or external:
                        self._off_predictions = {}
                        self._off_diagnostic_at = None
                    start_reason = (
                        "PREDICTIVE_START" if self.decision.state == "PREDICTIVE_ON"
                        else "THRESHOLD_START" if requested is True and not external else "UNKNOWN"
                    )
                    off_reason = (
                        "EXTERNAL_STOP" if external else
                        "PREDICTIVE_STOP" if predictive_stop or self.decision.state == "PREDICTIVE_OFF" else
                        "TARGET_REACHED" if self.decision.state == "IDLE" else
                        "SAFETY_STOP" if self.decision.state == "FAULT" else
                        "MANUAL_STOP" if self.controller.mode == "off" else "UNKNOWN"
                    )
                    self.curve_tracker.switch(
                        aggregate, wall_now, start_reason=start_reason,
                        off_reason=off_reason, mode=self.prediction_mode.upper(),
                        # Match both models with the same measured OFF conditions; related: history.py.
                        off_context=self.observation.off_context(now) if aggregate is False else None,
                        off_slope=self.observation.temperature_slope,
                        response_observed=self.observation.response_observed if aggregate is False else None,
                        sunrise_saving=self._sunrise_coast,
                        sunrise_prediction=(
                            {"off_model": live_forecast.get("off_model"),
                             "predicted_peak": live_forecast.get("predicted_peak")}
                            if sunrise_stop else None
                        ),
                        target_peak_temperature=predictive_stop.target if predictive_stop else self.controller.target + (
                            self.controller.settings.heat_hot_tolerance if self.controller.mode == "heat"
                            else self.controller.settings.hot_tolerance),
                        outdoor_temperature=(self._optional_temperature(self.outdoor_sensor, now)
                                             if aggregate is True else None),
                    )
                    # Seed with the remaining validity of the last outdoor report; related: curve_learning.py.
                    if aggregate is False and self.outdoor_sensor is not None:
                        outdoor = self._optional_temperature(self.outdoor_sensor, now)
                        reported_at = self._optional_reported_at.get(self.outdoor_sensor)
                        if outdoor is not None and reported_at is not None:
                            self.curve_tracker.report_cooling_outdoor(
                                wall_now, outdoor,
                                wall_now + self.controller.settings.sensor_timeout - (now - reported_at),
                            )
                    if external:
                        self.curve_tracker.invalidate("EXTERNAL_OVERRIDE")
                    elif late_run:
                        self.curve_tracker.invalidate(LATE_HEATER_ON)
                    self._queue_curve_results()
                if late_run or (external and self.controller.mode != "off"):
                    self.observation.invalidate_cycle(aggregate)
                else:
                    self.observation.observe_heater(aggregate, now, temperature)
            else:
                self.curve_tracker.switch(None, time.time())
                if self._heater_unavailable_started is None:
                    self._mark_heater_unavailable(now)
                if len(self.heaters) > 1:
                    self.actuator.request(False, retry=True, force=True)
            if aggregate is False:
                self.controller.startup_off_seen = True
                # A repeated OFF cannot confirm cancellation of an in-flight ON.
                # Related: actuator.py tracks actual observed transitions.
                if previous is True:
                    self._off_transition_pending = False
            if external and self.controller.mode != "off":
                self.controller.mode = "off"
                self._fault("external_override")
                if len(self.heaters) > 1:
                    self.actuator.request(False, retry=True, force=True)
            elif aggregate is True and self._off_transition_pending:
                self._fault("external_override")
                self.actuator.request(False, retry=True, force=True)
            if (previous is None and aggregate is not None and not was_pending
                    and self.controller.mode != "off"):
                self.actuator.request(False, retry=True)
        self.evaluate()

    def _consume_temperature(self, temperature: float | None, now: float) -> None:
        """Feed one measured report to curve and thermal observation learning."""
        self.curve_tracker.report_temperature(temperature, time.time())
        self._queue_curve_results()
        if temperature is None:
            self._off_predictions = {}
            self._off_peak_deadlines = {}
            self._off_diagnostic_at = None
        completed_cycles = self.observation.completed_cycles
        observed_off_at = self.observation.off_at
        self.observation.report_temperature(temperature, now)
        if (self.observation.completed_cycles > completed_cycles
                and not self._learning_reset_pending and not self._sunrise_coast):
            actual_peak = self.observation.last_cycle.peak_temperature
            if actual_peak is not None:
                off_at = self._off_diagnostic_at
                if off_at is None and observed_off_at is not None:
                    off_at = time.time() - (now - observed_off_at)
                peak_at = (off_at + self.observation.last_cycle.peak_delay_minutes * 60
                           if off_at is not None else None)
                self._record_peak_comparison(actual_peak, off_at, peak_at)
            self.thermal_model.add_cycle(self.observation.last_cycle)
            self.learning_store.schedule(self.thermal_model.snapshot())

    # Room aggregation and learning hygiene; related: rooms.py, climate.py, config_flow.py.
    def _seed_rooms(self, now: float, previous: float | None = None) -> None:
        """Build the aggregator from current HA states, ageing reports by HA's last_reported."""
        rooms = self.room_aggregator = RoomAggregator(
            self.rooms, self.controller.settings.sensor_timeout, occupancy_dwell=self.occupancy_dwell)
        wall_now = time.time()
        latest = None
        for entity_id in rooms.sensors:
            state = self.hass.states.get(entity_id)
            reported = getattr(state, "last_reported", None)
            reported_at = now
            if isinstance(reported, datetime):
                reported_at = now - max(0.0, wall_now - reported.timestamp())
                latest = reported if latest is None or reported > latest else latest
            rooms.report_sensor(entity_id, self._temperature(state), reported_at)
        for entity_id in rooms.occupancy_sensors:
            # The first report counts at once: HA restores last_changed at startup, so it cannot age the dwell.
            rooms.report_occupancy(entity_id, getattr(self.hass.states.get(entity_id), "state", None), now)
        self.temperature_last_reported = latest
        if previous is not None:
            # A live room edit blends from the value shown before the edit.
            rooms.active_rooms, rooms.temperature = (), previous
        rooms.update(now)

    def _refresh_rooms(self, now: float) -> float | None:
        """Re-aggregate at ``now``; exclude learning while the room set changes or blends."""
        rooms = self.room_aggregator
        if rooms.update(now, hold=self._room_reference_frozen()) or rooms.blending(now):
            self._exclude_room_transition()
        return rooms.temperature

    def _room_reference_frozen(self) -> bool:
        """Keep the room set while heating runs and until its post-OFF peak is confirmed.

        A set change during that window would exclude the cycle from learning, so it
        waits as ``pending_rooms``; the window ends at the confirmed peak or the peak
        observation limit (the curve cycle then leaves the post-heat phase).
        """
        if self.actuator.observed is True or self.actuator.pending is True:
            return True
        cycle = self.curve_tracker.cycle
        if (cycle is not None and cycle.off_at is not None and cycle.peak_at is None
                and not cycle.invalid_reason):
            return True
        # The thermal model confirms its own peak; bound by the observation limit without reports.
        off_at = self.observation.off_at
        return (self.observation.heater_state is False and off_at is not None
                and self.hass.loop.time() - off_at < self.peak_observation_seconds)

    def set_occupancy_dwell(self, seconds: float) -> None:
        """Apply an edited occupancy dwell without a reload; related: __init__.py."""
        self.occupancy_dwell = float(seconds)
        if self.room_aggregator is not None and self.started:
            self.room_aggregator.set_occupancy_dwell(self.occupancy_dwell, self.hass.loop.time())
            self.evaluate()

    def _exclude_room_transition(self) -> None:
        """Mark the current curve cycle and abort the thermal observation window."""
        cycle = self.curve_tracker.cycle
        if cycle is not None and not cycle.invalid_reason:
            cycle.invalid_reason = ROOM_SET_CHANGED
        self.observation.invalidate_cycle(self.actuator.observed)

    def set_rooms(self, rooms) -> None:
        """Apply edited rooms without a reload; the change itself is excluded from learning."""
        if self.controller.stopping:
            raise ValueError("The integration is stopping; retry after reload")
        self.rooms = tuple(rooms)
        self.room_aggregator = None
        if not self.started:
            return
        now = self.hass.loop.time()
        if self.rooms:
            self._seed_rooms(now, previous=self.controller.temperature)
        else:
            self.temperature_last_reported = getattr(self.hass.states.get(self.sensor), "last_reported", None)
        self._exclude_room_transition()
        self.evaluate()

    def room_attributes(self) -> dict:
        """Expose per-room temperatures, the active set and blend end; related: climate.py."""
        rooms = self.room_aggregator
        if rooms is None and self.rooms:                    # configured but not started yet
            return {"room_temperatures": {room.name: None for room in self.rooms},
                    "active_rooms": [], "pending_rooms": None, "room_blend_until": None}
        if rooms is None:
            temperature = self._temperature(self.hass.states.get(self.sensor))
            return {"room_temperatures": {self.sensor: temperature},
                    "active_rooms": [self.sensor] if temperature is not None else [],
                    "pending_rooms": None, "room_blend_until": None}
        now = self.hass.loop.time()
        until = rooms.blend_until if rooms.blending(now) else None
        return {
            "room_temperatures": {name: (round(value, 2) if value is not None else None)
                                  for name, value in rooms.room_temperatures(now).items()},
            "active_rooms": list(rooms.active_rooms or ()),
            # Selected set held back while heating runs; related: _room_reference_frozen.
            "pending_rooms": list(rooms.pending_rooms) if rooms.pending_rooms is not None else None,
            "room_blend_until": (datetime.fromtimestamp(time.time() + until - now, self._local_zone()).isoformat()
                                 if until is not None else None),
        }

    def _optional_temperature(self, entity_id: str | None, now: float) -> float | None:
        """Read a selected learning sensor only after a recent valid HA report."""
        if entity_id is None:
            return None
        reported_at = self._optional_reported_at.get(entity_id)
        if (reported_at is None
                or now - reported_at >= self.controller.settings.sensor_timeout):
            return None
        return self._temperature(self.hass.states.get(entity_id))

    def _minimum_off_deadline(self) -> float:
        """Return the configured OFF deadline extended by the last ON runtime."""
        configured = self.actuator.changed_at + self.controller.settings.minimum_off_time
        return max(configured, self._minimum_off_until or configured)

    def _local_zone(self):
        zone_name = getattr(getattr(self.hass, "config", None), "time_zone", None)
        return UTC if zone_name in (None, "UTC") else ZoneInfo(zone_name)

    # Resolve daily schedule boundaries on the HA local clock; related: time.py, storage.py.
    def _sunrise_window(self, timestamp: float) -> tuple[bool, float | None]:
        start, end = self.sunrise_start, self.sunrise_end
        if not self.sunrise_enabled or start == end:
            return False, None
        zone = self._local_zone()
        local = datetime.fromtimestamp(timestamp, zone)
        clock = local.time()
        active = start <= clock < end if start < end else clock >= start or clock < end
        # Check both folds so a repeated local time can trigger a fresh evaluation.
        boundaries = (
            datetime.combine(local.date() + timedelta(days=day), boundary, zone)
            .replace(fold=fold).timestamp()
            for day in (0, 1) for boundary in (start, end) for fold in (0, 1)
        )
        return active, min(value - timestamp for value in boundaries if value > timestamp)

    def _predictive_off_target(self) -> float:
        base = self.controller.target + (0 if self._sunrise_active else self.controller.settings.hot_tolerance)
        return base if self._schedule_off_target is None else min(base, self._schedule_off_target)

    # Daily target schedule: boundaries, manual override and AUTO lookahead; related: schedule.py, climate.py.
    def _schedule_now(self, timestamp: float) -> datetime:
        return datetime.fromtimestamp(timestamp, self._local_zone())

    def _schedule_upcoming(self, timestamp: float):
        """Next boundary that has not already been applied (a pre-heat may apply one early)."""
        after = max(timestamp, self._schedule_last_fire or timestamp)
        return next_slot(self.schedule_slots, self._schedule_now(after))

    def _apply_schedule(self, occurrence) -> None:
        self._schedule_last_fire = occurrence.at.timestamp()
        self.schedule_override_until = None
        self._change_target(occurrence.slot.temperature)

    def _schedule_tick(self, wall_now: float) -> float | None:
        """Apply a due slot and the AUTO pre-heat; return seconds to the next schedule check."""
        self.schedule_preheat = None
        off_target, self._schedule_off_target = self._schedule_off_target, None
        if not self.schedule_enabled or not self.schedule_slots:
            if off_target is not None:
                self._clear_runtime_off_schedule()
            return None
        if self.schedule_override_until is not None and wall_now >= self.schedule_override_until:
            self.schedule_override_until = None
        active = active_slot(self.schedule_slots, self._schedule_now(wall_now))
        # AWAY skips boundaries without consuming them; set_preset restores the active slot.
        if (self.preset == "home" and active is not None
                and (self._schedule_last_fire is None or active.at.timestamp() > self._schedule_last_fire)):
            self._apply_schedule(active)
        upcoming = self._schedule_upcoming(wall_now)
        start_at = None
        if upcoming is not None:
            start_at = self._schedule_preheat_check(upcoming, upcoming.at.timestamp(), wall_now)
            if start_at is True:
                # The raising slot is now applied; look ahead to the following boundary.
                start_at, upcoming = None, self._schedule_upcoming(wall_now)
        if upcoming is None:
            return None
        at = upcoming.at.timestamp()
        self._schedule_off_target = self._schedule_early_stop_target(upcoming, at, wall_now)
        if self._schedule_off_target != off_target:
            # Re-plan the reserved runtime cutoff against the new goal, as sunrise saving does.
            self._clear_runtime_off_schedule()
        candidates = [at, at - MAX_PREHEAT_LEAD_MINUTES * 60, start_at]
        return min(value for value in candidates if value is not None and value > wall_now) - wall_now

    def _schedule_preheat_check(self, upcoming, at: float, wall_now: float):
        """Apply a raising slot early by the learned lead; True when applied, else its start time."""
        if (self.controller.mode != "auto" or self.preset != "home" or self.prediction_mode == "eco"
                or self.schedule_override_until is not None or self._learning_reset_pending
                or upcoming.slot.temperature <= self.controller.target
                or at - wall_now > MAX_PREHEAT_LEAD_MINUTES * 60):
            return None
        temperature = self.controller.temperature
        info = self.schedule_preheat = {
            "slot_at": upcoming.at.isoformat(), "temperature": upcoming.slot.temperature,
            "lead_minutes": None, "start_at": None, "status": "insufficient_evidence",
        }
        if temperature is not None and temperature >= upcoming.slot.temperature:
            info["status"] = "not_needed"
            return None
        model = (self.curve_store.model if self.curve_store is not None and not self._curve_storage_failed
                 else None)
        lead = preheat_lead_minutes(
            model, temperature, upcoming.slot.temperature,
            self._optional_temperature(self.outdoor_sensor, self.hass.loop.time()),
        )
        if lead is None:
            return None
        start_at = at - lead * 60
        info.update(lead_minutes=round(lead, 1), status="waiting",
                    start_at=datetime.fromtimestamp(start_at, upcoming.at.tzinfo).isoformat())
        if wall_now < start_at:
            return start_at
        _LOGGER.info("%s schedule pre-heat for %s (%.0f min lead)", self.heater, info["slot_at"], lead)
        info["status"] = "started"
        self._apply_schedule(upcoming)
        return True

    def _schedule_early_stop_target(self, upcoming, at: float, wall_now: float) -> float | None:
        """Lower the AUTO OFF goal when a lower slot begins before the learned residual Peak."""
        cycle = self.curve_tracker.cycle
        if (self.controller.mode != "auto" or self.preset != "home" or self.schedule_override_until is not None
                or upcoming.slot.temperature >= self.controller.target or cycle is None
                or self.curve_store is None or self._curve_storage_failed
                or len(self.curve_store.model.runtime_samples) < MIN_SCHEDULE_RUNTIME_SAMPLES):
            return None
        delay = self.curve_store.model.peak_delay_minutes(cycle.curve_type)
        if delay is None or at - wall_now > delay * 60:
            return None
        return upcoming.slot.temperature + self.controller.settings.hot_tolerance

    def schedule_attributes(self) -> dict:
        """Expose schedule state for climate attributes; related: climate.py."""
        if not self.schedule_slots:
            return {"schedule_enabled": False, "schedule_next": None, "schedule_active_slot": None,
                    "schedule_override_until": None, "schedule_preheat": None}
        now = self._schedule_now(time.time())
        upcoming = next_slot(self.schedule_slots, now) if self.schedule_enabled else None
        active = active_slot(self.schedule_slots, now) if self.schedule_enabled else None
        override = self.schedule_override_until
        return {
            "schedule_enabled": self.schedule_enabled,
            "schedule_next": ({"time": upcoming.at.isoformat(), "temperature": upcoming.slot.temperature}
                              if upcoming else None),
            "schedule_active_slot": active.slot.as_dict() if active else None,
            "schedule_override_until": (datetime.fromtimestamp(override, now.tzinfo).isoformat()
                                        if override is not None else None),
            "schedule_preheat": self.schedule_preheat,
        }

    def set_schedule_enabled(self, enabled: bool) -> None:
        """Enable applies the active slot at once; related: switch.py."""
        if self.controller.stopping:
            raise ValueError("The integration is stopping; retry after reload")
        if enabled and not self.schedule_slots:
            raise ValueError("Add at least one schedule slot in the integration options first")
        self.schedule_enabled = enabled
        self._schedule_last_fire = self.schedule_override_until = None
        self.evaluate()

    def set_schedule_slots(self, slots) -> None:
        """Replace slots from saved options without a reload; related: __init__.py."""
        if self.controller.stopping:
            raise ValueError("The integration is stopping; retry after reload")
        self.schedule_slots = tuple(slots)
        self.schedule_enabled = self.schedule_enabled and bool(self.schedule_slots)
        self._schedule_last_fire = self.schedule_override_until = None
        self.evaluate()

    @property
    def sunrise_saving_active(self) -> bool:
        """Expose whether AUTO is using the saving window; related: climate.py, frontend/panel.js."""
        return self.controller.mode == "auto" and self._sunrise_active

    def set_sunrise_schedule(self, *, enabled: bool | None = None,
                             start: ClockTime | None = None, end: ClockTime | None = None) -> None:
        """Update the schedule and re-evaluate AUTO; related: switch.py, time.py."""
        if self.controller.stopping:
            raise ValueError("The integration is stopping; retry after reload")
        if enabled is not None:
            self.sunrise_enabled = enabled
        if start is not None:
            self.sunrise_start = start.replace(tzinfo=None)
        if end is not None:
            self.sunrise_end = end.replace(tzinfo=None)
        self.evaluate()

    def _aggregate_heater_state(self) -> bool | None:
        """Return a state only when every room switch confirms the same value."""
        values = tuple(self._heater_states.values())
        if not values or any(value is None for value in values):
            return None
        return values[0] if all(value == values[0] for value in values) else None

    def _mark_heater_unavailable(self, now: float) -> None:
        """Latch unavailable only when the aggregate switch state stays unknown for 10s."""
        if self._heater_unavailable_started is None:
            self._heater_unavailable_started = now

    async def _send(self, heating: bool) -> None:
        """Send heater actions; the actuator separately confirms HA state."""
        switches = [h for h in self.heaters if h.startswith("switch.")]
        climates = [h for h in self.heaters if h.startswith("climate.")]
        if switches:
            await self.hass.services.async_call(
                "switch", "turn_on" if heating else "turn_off",
                {"entity_id": switches[0] if len(switches) == 1 else switches},
                blocking=True,
            )
        for entity_id in climates:
            state = self.hass.states.get(entity_id)
            if state is not None and state.state != "off" and not climate_band_valid(state):
                raise RuntimeError(f"{entity_id} setpoint range cannot express room heating")
            if heating and state is not None and state.state == "off":
                await self.hass.services.async_call(
                    "climate", "set_hvac_mode",
                    {"entity_id": entity_id, "hvac_mode": "heat"}, blocking=True,
                )
            await self.hass.services.async_call(
                "climate", "set_temperature",
                {"entity_id": entity_id,
                 "temperature": climate_setpoint(state, heating)},
                blocking=True,
            )

    def _fault(self, fault: str) -> None:
        if fault not in self.controller.faults:
            _LOGGER.warning("%s entered fault: %s", self.heater, fault)
        self.controller.faults.add(fault)
        self._queue_evaluate()

    def _queue_evaluate(self) -> None:
        """Coalesce actuator completions without recursively starting commands."""
        if self.started and not self._closed and self._queued is None:
            self._queued = self.hass.loop.call_soon(self._evaluate_queued)

    def _evaluate_queued(self) -> None:
        self._queued = None
        self.evaluate()

    def evaluate(self) -> None:
        """Perform an atomic decision and schedule the next relevant deadline."""
        if not self.started or self._closed:
            return
        now = self.hass.loop.time()
        sunrise_active, sunrise_delay = self._sunrise_window(time.time())
        if sunrise_active != self._sunrise_active:
            self._sunrise_active = sunrise_active
            self._clear_runtime_off_schedule()
        if self.actuator.pending is not False:
            self._predictive_stop = None
        if self._heater_unavailable_started is not None:
            if self._aggregate_heater_state() is not None:
                self._heater_unavailable_started = None
                self.controller.faults.discard("heater_unavailable")
            elif now - self._heater_unavailable_started >= HEATER_UNAVAILABLE_DELAY:
                self._heater_unavailable_started = None
                self.controller.faults.add("heater_unavailable")
        if self.curve_store is not None and now >= self._curve_cleanup_at:
            self._curve_cleanup_at = now + 24 * 3600
            task = asyncio.create_task(self._cleanup_curves())
            self._curve_tasks.add(task)
            task.add_done_callback(self._curve_tasks.discard)
        self.curve_tracker.advance(time.time())
        self._queue_curve_results()
        self._read_current_temperature(now)
        schedule_delay = self._schedule_tick(time.time())
        decision = self.controller.decide(
            now, self.actuator.observed, self.actuator.changed_at,
            minimum_off_deadline=self._minimum_off_deadline(),
        )
        self.off_prediction = None
        self.hybrid_control_support = None
        # Clear stale start diagnostics when safety, heating or residual waiting takes priority.
        # Related: climate.py, frontend/panel.js.
        self.start_prediction = {"predicted_minimum": None, "status":
            "disabled" if self.prediction_mode == "eco" else
            "inactive" if self.controller.mode != "auto" else
            "heating" if self.actuator.observed is True else "blocked"}
        # The thermostat and safety decisions take priority over the runtime schedule.
        # Related: controller.py, _runtime_cutoff_decision.
        if decision.state != "HEATING" or self.actuator.observed is not True:
            self._clear_runtime_off_schedule()
        if self.controller.mode == "auto" and not self._learning_reset_pending:
            curve_decision = self._safe_model_prediction("curve", decision, now)
            if curve_decision is None:
                self._clear_runtime_off_schedule()
                if self._curve_storage_failed:
                    self.curve_fallback_reason = "CURVE_STORAGE_ERROR"
                elif (self.actuator.observed is True and decision.state == "HEATING"
                      and self.curve_store is not None
                      and len(self.curve_store.model.runtime_samples) < 3):
                    self.curve_fallback_reason = "INSUFFICIENT_RUNTIME_SAMPLES"
                elif self.actuator.observed is True and decision.state == "HEATING":
                    self.curve_fallback_reason = "INSUFFICIENT_OFF_MODEL_DATA"
                else:
                    self.curve_fallback_reason = "INSUFFICIENT_CURVE_DATA"
                # ON prediction remains independent. An unsupported OFF model uses the thermostat decision.
                if self.actuator.observed is False:
                    decision = self._safe_model_prediction("existing", decision, now) or decision
            else:
                self.curve_fallback_reason = None
                decision = curve_decision
        # Apply remembered shortfalls to every predictive OFF path, including a committed cutoff.
        # Related: curve_learning.py, curve_storage.py.
        cycle = self.curve_tracker.cycle
        if (decision.state == "PREDICTIVE_OFF" and self.curve_store is not None
                and cycle is not None and cycle.baseline is not None):
            minimum = self.curve_store.model.shortfall_minimum(
                cycle.baseline, self._predictive_off_target(),
                cycle.outdoor_temperature, time.time())
            if now - self.actuator.changed_at < minimum * 60:
                self.curve_fallback_reason = "PREVIOUS_HEATING_SHORTFALL"
                decision = Decision(True, "HEATING", self.actuator.changed_at + minimum * 60)
        if self._learning_reset_in_progress and decision.heating:
            decision = Decision(False, "IDLE")
        if decision.state != self.decision.state:
            _LOGGER.info("%s control state: %s", self.heater, decision.state)
        self.decision = decision
        # While a heater entity is briefly unavailable a command would be dropped by HA and
        # time out into an actuation fault; the recovery state event re-runs this decision.
        if self.controller.mode != "off" and not self._heater_hold:
            # Freeze the exact forecast sent to the actuator; related: actuator.py, curve_storage.py.
            if (decision.state == "PREDICTIVE_OFF" and self.off_prediction
                    and cycle is not None and self._predictive_stop is None
                    and self.actuator.pending is not False and not self.actuator.off_exhausted):
                self._predictive_stop = PredictiveStop(
                    cycle.id, self._predictive_off_target(), deepcopy(self.off_prediction), self._sunrise_active,
                )
            self.actuator.request(decision.heating)
        if self._late_on_resend and self.actuator.off_exhausted and not self._heater_hold:
            self._late_on_resend = False
            self.actuator.request(False, retry=True)
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None
        # Re-read HA's current state before controller report aging could expire it.
        deadlines = [now + self.controller.settings.sensor_timeout]
        if sunrise_delay is not None:
            deadlines.append(now + sunrise_delay)
        if schedule_delay is not None:
            deadlines.append(now + schedule_delay)
        # Refresh held-state predictive slopes at five-minute boundaries without synthetic reports.
        # Related: history.py advance_time and TemperatureHistory.slope.
        if self.controller.mode == "auto" and self.controller.temperature is not None:
            deadlines.append((int(now // 300) + 1) * 300)
        if self._heater_unavailable_started is not None:
            deadlines.append(self._heater_unavailable_started + HEATER_UNAVAILABLE_DELAY)
        # Expire stale room sensors and advance a running blend without new reports.
        if self.room_aggregator is not None:
            room_deadline = self.room_aggregator.next_deadline(now)
            if room_deadline is not None:
                deadlines.append(room_deadline)
        if self.curve_store is not None:
            deadlines.append(self._curve_cleanup_at)
        cycle = self.curve_tracker.cycle
        if cycle is not None:
            # The curve clock uses UTC seconds; the actuator clock stays monotonic.
            wall_now = time.time()
            curve_deadlines = [
                cycle.cooling_next_tick if cycle.peak_at is not None else cycle.next_tick
            ]
            if cycle.off_at is not None and cycle.peak_at is None:
                curve_deadlines.append(cycle.off_at + self.peak_observation_seconds)
            deadlines.extend(
                now + max(0.001, value - wall_now)
                for value in curve_deadlines if value is not None and value > wall_now
            )
        if decision.deadline is not None:
            deadlines.append(decision.deadline)
        if (self.controller.mode != "off" and decision.state == "HEATING"
                and self.actuator.observed is True):
            minimum_on_deadline = self.actuator.changed_at + self.controller.settings.minimum_on_time
            if now < minimum_on_deadline:
                deadlines.append(minimum_on_deadline)
        if (self.controller.mode != "off" and self.actuator.observed is False
                and decision.state in ("IDLE", "WAIT_MIN_OFF", "HEATING")):
            minimum_off_deadline = self._minimum_off_deadline()
            if now < minimum_off_deadline:
                deadlines.append(minimum_off_deadline)
        if deadlines:
            self._timer = self.hass.loop.call_later(max(0.001, min(deadlines) - now), self.evaluate)
        if not self._learning_reset_in_progress:
            self.store.schedule(self.snapshot())
        self._notify()

    def _queue_curve_results(self) -> None:
        """Persist curve results and retain peak comparisons if basic observation expired."""
        results = self.curve_tracker.take_results()
        if self._learning_reset_pending:
            return
        comparisons = {}
        for result in results:
            if (result.curve_type != "COOLING" and result.off_at is not None
                    and result.peak_at is not None and result.peak_temperature is not None
                    and not result.invalid_reason):
                self._record_peak_comparison(
                    result.peak_temperature, result.off_at, result.peak_at,
                    completed_at=result.ended_at, sunrise_saving=result.sunrise_saving,
                )
                # Capture before async writes or a later round replaces the live comparison; related: curve_storage.py.
                comparison = self.last_peak_comparison
                if (comparison and comparison.get("off_at") is not None
                        and abs(comparison["off_at"] - result.off_at) <= 30):
                    comparisons[result.cycle_id, result.curve_type] = deepcopy(comparison)
        if self.curve_store is None:
            return
        for result in results:
            task = asyncio.create_task(self._save_curve_result(result, comparisons.get((result.cycle_id, result.curve_type))))
            self._curve_tasks.add(task)
            task.add_done_callback(self._curve_tasks.discard)

    # Compare against matching OFF metadata from live or restored state; related: storage.py, climate.py.
    def _record_peak_comparison(self, actual_peak: float, off_at: float | None,
                                peak_at: float | None, *, completed_at: float | None = None,
                                sunrise_saving: bool = False) -> None:
        """Pair a confirmed peak with its OFF forecast, including after a restart."""
        completed_at = time.time() if completed_at is None else completed_at
        off_prediction = self.last_off_prediction or {}
        prediction_off_at = off_prediction.get("off_at")
        matches_live = (off_at is not None and self._off_diagnostic_at is not None
                        and abs(off_at - self._off_diagnostic_at) <= 30)
        matches_saved = (off_at is not None and isinstance(prediction_off_at, (int, float))
                         and abs(off_at - prediction_off_at) <= 30)
        sunrise_saving = sunrise_saving or (matches_saved and off_prediction.get("sunrise_saving") is True)
        predictions = (dict(self._off_predictions) if matches_live else
                       dict(off_prediction.get("predictions", {})) if matches_saved else {})
        if (self.last_peak_comparison is not None and off_at is not None
                and self.last_peak_comparison.get("off_at") is not None
                and abs(self.last_peak_comparison["off_at"] - off_at) <= 30):
            return
        errors = {model: value - actual_peak for model, value in predictions.items()}
        off_confidences = off_prediction.get("confidences", {}) if matches_saved else {}
        off_counts = off_prediction.get("comparison_counts", {}) if matches_saved else {}
        comparison_confidences = {model: off_confidences.get(model) for model in predictions}
        comparison_counts = {model: off_counts.get(model, 0) for model in predictions}
        # A confirmed Peak closes the feedback loop: actual minus predicted is the correction
        # for the next comparable OFF forecast. Keep it bounded for sensor/model outliers.
        for model, error in (() if sunrise_saving else errors.items()):
            # CurveStore learns only from committed, admitted samples; related: curve_storage.py.
            if model == "curve" and isinstance(self.curve_store, CurveStore):
                continue
            if model == "curve" and matches_saved and off_prediction.get("off_learning_source") == "long_term":
                continue
            if model == "curve" and matches_saved and off_prediction.get("peak_forecast") is not None:
                feedback = (self.hybrid_feedback if self._feedback_model(model, off_prediction["peak_forecast"]) == "hybrid"
                            else self.additive_feedback)
                feedback["errors"] = (feedback["errors"]+[error])[-20:]
                # Increment by remaining corrected error, rather than shrinking the existing correction twice.
                feedback["bias"] = max(-.5, min(.5, feedback["bias"]-.2*error))
                continue
            if model in self.prediction_bias:
                self.prediction_errors[model].append(error)
                self.prediction_errors[model] = self.prediction_errors[model][-20:]
                correction = actual_peak - predictions[model]
                previous_weight = 1.0 if model == "curve" else 0.8
                self.prediction_bias[model] = max(-0.5, min(
                    0.5, self.prediction_bias[model] * previous_weight + correction * 0.2
                ))
        self.last_peak_comparison = {
            "actual_peak": actual_peak, "predictions": predictions,
            "errors": errors, "confidences": comparison_confidences,
            "comparison_counts": comparison_counts,
            "off_at": off_at, "peak_at": peak_at,
            "completed_at": completed_at,
        }
        if sunrise_saving:
            self.last_peak_comparison["sunrise_saving"] = True
        if matches_saved and off_prediction.get("off_model") in OFF_MODELS and "curve" in predictions:
            self.last_peak_comparison["off_model"] = off_prediction["off_model"]
            if off_prediction.get("off_learning_source") == "long_term":
                self.last_peak_comparison["off_learning_source"] = "long_term"
            if off_prediction["off_model"] == "hybrid" and "hybrid_summary_peak" in off_prediction:
                self.last_peak_comparison["hybrid_summary_peak"] = off_prediction["hybrid_summary_peak"]
        # Capture the model as it exists at confirmation, never recalculate on UI reads.
        # Related: curve_api.py, storage.py, climate.py and frontend/panel.js.
        if peak_at is not None and not sunrise_saving:
            from .curve_api import cooling_prediction
            self.last_cooling_prediction = cooling_prediction(self, peak_at, actual_peak, completed_at)
        if matches_live or matches_saved:
            self._off_predictions = {}
            self._off_peak_deadlines = {}
            self._off_diagnostic_at = None
        self.store.schedule(self.snapshot())
        self._notify()

    # Persist frozen prediction evidence alongside its measured cycle; related: curve_storage.py.
    async def _save_curve_result(self, result, comparison=None) -> None:
        try:
            if comparison is None:
                await self.curve_store.save(result)
            else:
                await self.curve_store.save(result, comparison)
            if isinstance(self.curve_store, CurveStore) and getattr(result, "curve_type", None) in (
                "WARM_HEATING", "PREDICTIVE_WARM_HEATING",
            ):
                self._restore_control_feedback()
                self.store.schedule(self.snapshot())
            self._notify()
        except Exception as err:
            self._curve_storage_failed = True
            _LOGGER.error("Curve segment could not be saved (%s)", type(err).__name__)
            self._queue_evaluate()

    # Replay admitted errors so a newly quarantined cycle cannot retain a bias contribution.
    # Related: curve_storage.py and storage.py.
    def _restore_control_feedback(self) -> None:
        self.prediction_bias["curve"] = 0.0
        self.prediction_errors["curve"] = []
        self.hybrid_feedback = {"bias": 0.0, "errors": []}
        for comparison in self.curve_store.control_feedback:
            error = comparison.get("errors", {}).get("curve")
            if type(error) not in (int, float) or not isfinite(error) or comparison.get("off_learning_source") == "long_term":
                continue
            if comparison.get("off_model") == "hybrid":
                feedback = self.hybrid_feedback
            else:
                feedback = {"bias": self.prediction_bias["curve"], "errors": self.prediction_errors["curve"]}
            feedback["errors"] = (feedback["errors"] + [error])[-20:]
            feedback["bias"] = max(-.5, min(.5, feedback["bias"] - .2 * error))
            if comparison.get("off_model") == "runtime":
                self.prediction_bias["curve"] = feedback["bias"]
                self.prediction_errors["curve"] = feedback["errors"]

    async def _cleanup_curves(self) -> None:
        try:
            await self.curve_store.cleanup()
            if isinstance(self.curve_store, CurveStore):
                self._restore_control_feedback()
            self._notify()
        except Exception as err:
            self._curve_storage_failed = True
            _LOGGER.error("Curve raw cleanup failed (%s)", type(err).__name__)
            self._queue_evaluate()

    def _safe_model_prediction(self, model: str, decision: Decision, now: float) -> Decision | None:
        """Keep predictor failures outside actuator safety and timers; related: controller.py."""
        try:
            return (self._apply_curve_prediction(decision, now) if model == "curve"
                    else self._apply_learned_prediction(decision, now))
        except Exception as err:
            self.off_prediction = None
            _LOGGER.error("%s prediction unavailable (%s); using fallback", model, type(err).__name__)
            return None

    @staticmethod
    def _feedback_model(model: str, forecast: dict | None) -> str:
        if model != "curve" or forecast is None:
            return model
        return "hybrid" if forecast.get("kind") == HYBRID_VERSION else "additive"

    def _prediction_confidence(self, model: str) -> tuple[float | None, int]:
        """Estimate validated confidence from recent confirmed Peak errors; related: storage.py."""
        feedback = {"additive": self.additive_feedback, "hybrid": self.hybrid_feedback}.get(model)
        errors = feedback["errors"] if feedback is not None else self.prediction_errors.get(model, [])
        count = len(errors)
        if not count:
            return None, 0
        mean_absolute_error = sum(abs(value) for value in errors) / count
        # Five comparisons fill the evidence window; errors around 0.5 C halve the score.
        return min(1.0, count / 5) * exp(-mean_absolute_error / 0.5), count

    @property
    def active_off_model(self) -> str | None:
        """Report the live OFF forecast's model; related: climate.py, diagnostics.py."""
        return (self.off_prediction or {}).get("off_model")

    def _hybrid_peak(self, rows=None) -> dict | None:
        """Use the same sum at decision and confirmed OFF; related: peak_prediction.py, curve_storage.py."""
        cycle = self.curve_tracker.cycle
        # Allow HOME-trained OFF forecasts during AWAY without learning from it.
        # Related: curve_learning.py, curve_storage.py.
        if (self.curve_store is None or cycle is None or cycle.baseline is None
                or cycle.invalid_reason not in (None, "AWAY_CYCLE")):
            return None
        return residual_forecast(
            self.curve_store.model.peak_samples if rows is None else rows,
            start=cycle.baseline, temperature=self.controller.temperature,
            minutes=max(0, (time.time()-cycle.started_at)/60), outdoor=cycle.outdoor_temperature,
            now=time.time(), bias=self.hybrid_feedback["bias"],
            calibration=self._off_calibration,
        )

    def _apply_curve_prediction(self, decision: Decision, now: float) -> Decision | None:
        """Use learned heater-runtime response for OFF; related: curve_learning.py."""
        if self.curve_store is None or self._curve_storage_failed:
            return None
        model = self.curve_store.model
        temperature = self.controller.temperature
        if temperature is None or decision.state in ("FAULT", "OFF", "STARTUP"):
            return decision
        target = self.controller.target + self.controller.settings.hot_tolerance
        cycle = self.curve_tracker.cycle
        if cycle is not None and cycle.invalid_reason in ("EXTERNAL_OVERRIDE", LATE_HEATER_ON):
            return None
        if self.actuator.observed is False:
            learned_wait = self._wait_after_off(now, "curve")
            # Keep an OFF-edge forecast authoritative through the minimum-OFF
            # boundary: a low immediate reading must not restart floor heating
            # before its delayed residual heat has been observed.
            if learned_wait is not None and decision.state in ("IDLE", "WAIT_MIN_OFF", "HEATING"):
                return learned_wait
            if decision.state == "HEATING":
                if (cycle is not None and cycle.off_at is not None and cycle.peak_at is None
                        and not model.memory[cycle.curve_type].responses
                        and not model.off_profiles[cycle.curve_type]):
                    rise = model.residual_rise(cycle.curve_type)
                    delay = model.peak_delay_minutes(cycle.curve_type)
                    if rise is not None and delay is not None and cycle.off_temperature is not None:
                        until_peak = cycle.off_at + delay * 60 - time.time()
                        if until_peak > 0 and cycle.off_temperature + rise >= target:
                            return Decision(False, "PREDICTIVE_WAIT", now + until_peak)
            return self._predictive_start(decision, now)
        if decision.state != "HEATING" or self.actuator.observed is not True:
            return decision
        # Publish forecasts during minimum ON without allowing an early stop; related: diagnostics.py, panel.js.
        minimum_on = now - self.actuator.changed_at < self.controller.settings.minimum_on_time
        if cycle is None or cycle.baseline is None:
            return None
        target = self._predictive_off_target()
        # Reevaluate hybrid while retaining the runtime plan for fallback.
        # Related: peak_prediction.py, climate.py, frontend/panel.js, test_runtime.py.
        if cycle.invalid_reason not in (None, "AWAY_CYCLE"):
            return None
        hybrid = self._apply_hybrid_off(decision, minimum_on, target, temperature, cycle, model)
        if hybrid is not None:
            planned = self._runtime_off_planned_at
            if hybrid is decision and planned is not None and now < planned:
                deadline = min(planned, decision.deadline) if decision.deadline is not None else planned
                return replace(decision, deadline=deadline)
            return hybrid
        return self._apply_runtime_off(decision, now, minimum_on, target, temperature, cycle, model)

    # Evaluate recent and Long-term hybrid evidence before falling back; related: curve_learning.py.
    def _apply_hybrid_off(self, decision: Decision, minimum_on: bool, target: float,
                          temperature: float, cycle: CurveCycle, model: CurveStandards) -> Decision | None:
        # Early stops require measured runtime and independent duration support.
        # Related: peak_prediction.py, curve_learning.py, frontend/panel.js.
        wall_now = time.time()
        elapsed = (wall_now - cycle.started_at) / 60
        minimum = model.runtime_control_minimum(cycle.outdoor_temperature)
        left, right = duration_support(model.peak_samples, elapsed, wall_now)
        plan = self.runtime_off_plan
        advance = plan["planned_minutes"] - elapsed if plan else None
        guarded = plan is None or advance > 0
        self.hybrid_control_support = {
            "shorter_cycles": left, "longer_cycles": right,
            "advance_minutes": advance, "reason": None,
        }
        if minimum is not None and elapsed < minimum:
            self.hybrid_control_support["reason"] = "BELOW_MEASURED_RUNTIME"
            return None
        similar = None
        if guarded and (advance is None or advance > 5):
            similar = [row for row in model.peak_samples
                 if ((row["outdoor"] is None and cycle.outdoor_temperature is None)
                     or (row["outdoor"] is not None and cycle.outdoor_temperature is not None
                         and abs(row["outdoor"] - cycle.outdoor_temperature) <= 5))
                 and abs(row["start"] - cycle.baseline) <= .5
                 and abs(row["off"] - temperature) <= .5]
            left, right = duration_support(similar, elapsed, wall_now)
            self.hybrid_control_support.update(shorter_cycles=left, longer_cycles=right)
        summed = self._hybrid_peak() if similar is None else self._hybrid_peak(similar)
        insufficient = guarded and min(left, right) < 2
        if insufficient or summed is None or summed["duration_extrapolated"] or summed["nearby_samples"] < 3:
            wall_now = time.time()
            peak = model.predict_hybrid_summary(
                temperature, (wall_now - cycle.started_at) / 60, cycle.outdoor_temperature,
                wall_now, require_long_term=True,
            )
            if peak is None or (insufficient and advance is not None):
                self.hybrid_control_support["reason"] = (
                    "INSUFFICIENT_DURATION_SUPPORT" if insufficient else "INSUFFICIENT_HYBRID_EVIDENCE"
                )
                return None
            self.heating_prediction_info = {"model": "hybrid"}
            self.off_prediction = {"model": "curve", "off_model": "hybrid",
                                   "off_learning_source": "long_term", "predicted_peak": peak,
                                   "advance_minutes": advance,
                                   "generated_at": wall_now, "temperature": temperature}
            if not minimum_on and peak >= target:
                return Decision(False, "PREDICTIVE_OFF")
            return decision
        confidence, count = self._prediction_confidence("hybrid")
        self.heating_prediction_info = {"model": "hybrid"}
        self.off_prediction = {"model": "curve", "off_model": "hybrid", "predicted_peak": summed["predicted_peak"],
                                   "advance_minutes": advance,
                                   "confidence": confidence, "comparison_count": count,
                                   "accepted_cycles": summed["sample_count"], "peak_forecast": summed,
                                   "generated_at": time.time(), "temperature": temperature}
        if not minimum_on and summed["predicted_peak"] >= target:
            return Decision(False, "PREDICTIVE_OFF")
        return decision

    def _apply_runtime_off(self, decision: Decision, now: float, minimum_on: bool, target: float,
                           temperature: float, cycle: CurveCycle, model: CurveStandards) -> Decision | None:
        # Publish runtime forecasts during minimum ON and reserve the cutoff after it expires.
        # Related: peak_prediction.py, storage.py, panel.js.
        elapsed_minutes = max(0.0, (now - self.actuator.changed_at) / 60)
        if (self._runtime_off_planned_at is not None
                and self.runtime_off_plan["off_learning_source"] == "long_term"):
            fallback = self._apply_long_term_runtime(decision, now, elapsed_minutes, minimum_on)
            if fallback is not None:
                return fallback
            self._clear_runtime_off_schedule()
        # Invert the corrected curve and use the same measured support for the forecast.
        # Related: curve_learning.py and test_runtime.py.
        bias = self.prediction_bias["curve"]
        corrected_target = target - bias
        outdoor = cycle.outdoor_temperature
        failure_minimum = model.shortfall_minimum(cycle.baseline, target, outdoor, time.time())
        reserved = (self.runtime_off_plan["planned_minutes"]
                    if self._runtime_off_started_at == self.actuator.changed_at
                    and self.runtime_off_plan is not None else None)
        if reserved is not None and self.runtime_off_plan.get("off_learning_source") == "global":
            outdoor = None
        elif model._runtime_samples_for(outdoor) is not model.runtime_samples:
            local_points = model._runtime_curve(outdoor)
            local_required = model.required_heating_minutes(cycle.baseline, corrected_target, outdoor, points=local_points)
            local_minimum = model.runtime_control_minimum(outdoor)
            if (local_required is None or local_minimum is None
                    or corrected_target - cycle.baseline > local_points[-1][1]
                    or max(local_required, local_minimum, failure_minimum,
                           reserved if reserved is not None else elapsed_minutes) > local_points[-1][0]):
                outdoor = None
                if reserved is not None:
                    self._clear_runtime_off_schedule()
                    reserved = None
        runtime_points = model._runtime_curve(outdoor) if len(model.runtime_samples) >= 3 else []
        required_minutes = model.required_heating_minutes(
            cycle.baseline, corrected_target, outdoor, points=runtime_points,
        )
        predicted_peak = model.predicted_peak(
            cycle.baseline, elapsed_minutes, outdoor, points=runtime_points,
        )
        # If a scheduled model loses support, return to thermostat control for this decision.
        # Related: peak_prediction.py, test_runtime.py.
        if self._runtime_off_planned_at is not None and (required_minutes is None or predicted_peak is None):
            fallback = self._apply_long_term_runtime(decision, now, elapsed_minutes, minimum_on)
            if fallback is None:
                self._clear_runtime_off_schedule()
            return decision if fallback is None else fallback
        if required_minutes is not None and predicted_peak is not None:
            # The synthetic zero-minute anchor is display math, not observed shutdown support.
            # Related: curve_learning.py runtime_control_minimum and _runtime_cutoff_decision.
            samples = model._runtime_samples_for(outdoor)
            measured_minimum = min(row[0] for row in samples)
            supported_minimum = model.runtime_control_minimum(outdoor)
            minimum_minutes = max(supported_minimum or 0, failure_minimum)
            required_minutes = max(required_minutes, minimum_minutes)
            predicted_peak = max(temperature, predicted_peak + bias)
            learned_cycles = len(model.runtime_samples)
            runtime_curve_range = ({
                "minimum_heating_minutes": measured_minimum,
                "maximum_heating_minutes": runtime_points[-1][0],
                "minimum_peak_rise": runtime_points[0][1],
                "maximum_peak_rise": runtime_points[-1][1],
            } if runtime_points else None)
            # Validate the reserved duration, so a late callback does not invalidate an otherwise supported stop.
            # Related: _runtime_cutoff_decision and test_runtime.py.
            has_reservation = reserved is not None
            scheduled_minutes = reserved if has_reservation else required_minutes
            elapsed_above_range = bool(runtime_points and elapsed_minutes > runtime_points[-1][0])
            runtime_outside_support = supported_minimum is None or bool(runtime_points and (
                (elapsed_above_range and not has_reservation)
                or scheduled_minutes > runtime_points[-1][0]
                or corrected_target - cycle.baseline < runtime_points[0][1]
                or corrected_target - cycle.baseline > runtime_points[-1][1]
            ))
            self.off_prediction = {
                "model": "curve", "off_model": "runtime", "predicted_peak": predicted_peak,
                "peak_minutes": elapsed_minutes,
                "required_heating_minutes": required_minutes,
                "elapsed_heating_minutes": elapsed_minutes,
                "rise_start_delay_minutes": response[1] if (response := model._runtime_response(outdoor)) else None,
                "outdoor_bucket": model.outdoor_bucket(cycle.outdoor_temperature),
                "outdoor_conditioned": samples is not model.runtime_samples,
                "confidence": self._prediction_confidence("curve")[0],
                "comparison_count": self._prediction_confidence("curve")[1],
                "sample_coverage": min(1.0, learned_cycles / 5),
                "runtime_curve_range": runtime_curve_range,
                "runtime_extrapolated": runtime_outside_support or elapsed_above_range or elapsed_minutes < measured_minimum,
                "runtime_control_minimum": supported_minimum,
                "shortfall_minimum": failure_minimum,
                "memory_source": model.prediction_source, "current_weight": model.current_weight,
                # Anchor display-only OFF forecasts to their own sample and evidence; related: frontend/panel.js.
                "generated_at": time.time(), "temperature": temperature,
                "accepted_cycles": learned_cycles,
            }
            if runtime_outside_support:
                fallback = self._apply_long_term_runtime(decision, now, elapsed_minutes, minimum_on)
                if fallback is not None:
                    return fallback
            if minimum_on:
                return decision
            return self._runtime_cutoff_decision(
                decision, now, required_minutes, minimum_minutes, runtime_outside_support,
                source="global" if samples is model.runtime_samples else None,
            )

        fallback = self._apply_long_term_runtime(decision, now, elapsed_minutes, minimum_on)
        return (decision if minimum_on else None) if fallback is None else fallback

    # Use only an observed Long-term bracket and the existing single cutoff; related: curve_learning.py.
    def _apply_long_term_runtime(self, decision: Decision, now: float,
                                 elapsed_minutes: float, minimum_on: bool) -> Decision | None:
        cycle = self.curve_tracker.cycle
        temperature = self.controller.temperature
        if (cycle is None or cycle.invalid_reason not in (None, "AWAY_CYCLE")
                or cycle.baseline is None or temperature is None):
            return None
        model = self.curve_store.model
        target = self._predictive_off_target()
        wall_now = time.time()
        rise = target - cycle.baseline
        segment = model.long_term_runtime_segment(rise, cycle.outdoor_temperature, wall_now)
        if segment is None:
            return None
        group, (left, before), (right, after) = segment
        required = left + (right - left) * (rise - before) / (after - before)
        failure_minimum = model.shortfall_minimum(cycle.baseline, target, cycle.outdoor_temperature, wall_now)
        required = max(required, failure_minimum)
        # Include the actual minimum-ON gate in the allowed observation range.
        required = max(required, self.controller.settings.minimum_on_time / 60)
        has_reservation = (self._runtime_off_started_at == self.actuator.changed_at
                           and self._runtime_off_planned_at is not None)
        scheduled = self.runtime_off_plan["planned_minutes"] if has_reservation else required
        if not left <= scheduled <= right or required > right or (elapsed_minutes > right and not has_reservation):
            return None
        if has_reservation and scheduled < required:
            return None
        # Show a live OFF prediction only at a supported runtime; retain the reserved value for late callbacks.
        estimate_minutes = scheduled if elapsed_minutes > right and has_reservation else elapsed_minutes
        predicted_peak = None
        if left <= estimate_minutes <= right:
            predicted_peak = cycle.baseline + before + (after - before) * (estimate_minutes - left) / (right - left)
            predicted_peak = max(temperature, predicted_peak)
        self.off_prediction = {
            "model": "curve", "off_model": "runtime", "off_learning_source": "long_term",
            "predicted_peak": predicted_peak,
            "required_heating_minutes": scheduled, "elapsed_heating_minutes": elapsed_minutes,
            "runtime_control_minimum": left, "shortfall_minimum": failure_minimum,
            "runtime_curve_range": {"minimum_heating_minutes": left, "maximum_heating_minutes": right},
            "outdoor_bucket": model.outdoor_bucket(cycle.outdoor_temperature),
            "outdoor_conditioned": group != "GLOBAL", "generated_at": wall_now, "temperature": temperature,
        }
        if minimum_on:
            return decision
        return self._runtime_cutoff_decision(
            decision, now, required, max(left, failure_minimum), False, source="long_term",
        )

    def _clear_runtime_off_schedule(self, *, completed: bool = False) -> None:
        """Discard a pending runtime cutoff after an external control change."""
        if self._runtime_off_planned_at is not None and not completed:
            self.heating_prediction_info = {"model": None}
        self._runtime_off_started_at = None
        self._runtime_off_planned_at = None
        self.runtime_off_plan = None

    # Reserve one stop per run and let the next cycle's learning adjust future plans.
    # Related: curve_learning.py, controller.py, frontend/panel.js.
    def _runtime_cutoff_decision(
        self, decision: Decision, now: float, required_minutes: float,
        minimum_minutes: float, runtime_extrapolated: bool, *, source: str | None = None,
    ) -> Decision:
        """Stop at the reserved time while its learned support remains valid."""
        if (self._runtime_off_started_at is not None
                and self._runtime_off_started_at != self.actuator.changed_at):
            self._clear_runtime_off_schedule()
        if runtime_extrapolated or (self._runtime_off_planned_at is not None
                and self._runtime_off_planned_at < self.actuator.changed_at + minimum_minutes * 60):
            self._clear_runtime_off_schedule()
            return decision

        if self._runtime_off_planned_at is None:
            self._runtime_off_started_at = self.actuator.changed_at
            self._runtime_off_planned_at = self.actuator.changed_at + required_minutes * 60
            self.runtime_off_plan = {
                "model": "runtime", "planned_minutes": required_minutes,
                "planned_off_at": time.time() + self._runtime_off_planned_at - now,
                "off_learning_source": source,
            }
        if source is not None:
            self.runtime_off_plan["off_learning_source"] = source
        self.heating_prediction_info = dict(self.runtime_off_plan)
        planned_off_at = self._runtime_off_planned_at
        if now < planned_off_at:
            return Decision(True, "HEATING", planned_off_at)
        self._clear_runtime_off_schedule(completed=True)
        return Decision(False, "PREDICTIVE_OFF")

    def _predict_both_off(self, now: float, *, live_forecast: dict | None = None) -> dict:
        """Capture the learned runtime-curve peak at confirmed OFF; related: storage.py."""
        # Capture confidence alongside forecasts without changing their control contract.
        # Related: diagnostics.py; reset even when the current ON trace is unusable.
        self._off_prediction_confidences = {}
        self._off_peak_deadlines = {}
        self._off_peak_forecast = None
        temperature = self.controller.temperature
        if temperature is None:
            return {}
        predictions = {}
        cycle = self.curve_tracker.cycle
        # Freeze the model actually published for this stop, rather than replacing a runtime forecast.
        # Related: curve_storage.py, panel.js, test_runtime.py.
        live = (self.off_prediction or {}) if live_forecast is None else live_forecast
        summed = live.get("peak_forecast")
        if summed is None and not live and self.controller.mode == "auto":
            candidate = self._hybrid_peak()
            if candidate and not candidate["duration_extrapolated"] and candidate["nearby_samples"] >= 3:
                summed = candidate
        if summed is not None:
            self._off_peak_forecast = summed
            predictions["curve"] = summed["predicted_peak"]
            self._off_prediction_confidences["curve"] = self._prediction_confidence(self._feedback_model("curve", summed))[0]
            delay = self.curve_store.model.peak_delay_minutes(cycle.curve_type)
            if delay is not None:
                self._off_peak_deadlines["curve"] = now+delay*60
        if ("curve" not in predictions and live.get("model") == "curve"
                and live.get("predicted_peak") is not None):
            predictions["curve"] = live["predicted_peak"]
            self._off_prediction_confidences["curve"] = live.get("confidence")
            delay = self.curve_store.model.peak_delay_minutes(cycle.curve_type) if self.curve_store and cycle else None
            if delay is not None:
                self._off_peak_deadlines["curve"] = now + delay * 60
        if ("curve" not in predictions
                and self.curve_store is not None and cycle is not None
                and cycle.baseline is not None and cycle.invalid_reason in (None, "AWAY_CYCLE")):
            duration = max(0.0, (time.time() - cycle.started_at) / 60)
            peak = self.curve_store.model.predicted_peak(
                cycle.baseline, duration, cycle.outdoor_temperature
            )
            if peak is not None:
                predictions["curve"] = max(temperature, peak + self.prediction_bias["curve"])
                self._off_prediction_confidences["curve"] = self._prediction_confidence("curve")[0]
                # Preserve learned peak timing for the existing predictive-start wait.
                delay = self.curve_store.model.peak_delay_minutes(cycle.curve_type)
                if delay is not None:
                    self._off_peak_deadlines["curve"] = now + delay * 60

        profile = self.observation.heating_profile(now, self.controller.settings.sensor_timeout)
        if profile is not None:
            existing = self.thermal_model.predict_off_response(
                profile[0], self.observation.temperature_slope,
                context=self.observation.off_context(now),
                max_peak_wait_minutes=self.controller.settings.peak_observation_hours * 60,
            )
            if existing is not None:
                predictions["existing"] = temperature + existing.rise + self.prediction_bias["existing"]
                self._off_prediction_confidences["existing"] = self._prediction_confidence("existing")[0]
                self._off_peak_deadlines["existing"] = now + existing.peak_minutes * 60
        return predictions

    def _wait_after_off(self, now: float, model: str) -> Decision | None:
        """Reuse the OFF-baseline prediction without adding already observed rise twice."""
        if self.observation.off_at is None:
            return None
        deadline = self._off_peak_deadlines.get(model)
        peak = self._off_predictions.get(model)
        # Release a forecast when measured cooling exceeds a plausible small initial dip.
        # Related: history.py sustained Peak confirmation; sensor/actuator safety still takes precedence.
        baseline, temperature = self.observation.off_temperature, self.controller.temperature
        if baseline is not None and temperature is not None and temperature < baseline - 0.5:
            return None
        target = self.controller.target + self.controller.settings.hot_tolerance
        if deadline is not None and peak is not None and now < deadline and peak >= target:
            return Decision(False, "PREDICTIVE_WAIT", deadline)
        return None

    def _read_current_temperature(self, now: float) -> None:
        """Read HA state for control without inventing history.py learning samples."""
        temperature = (
            self._refresh_rooms(now) if self.room_aggregator is not None
            else self._temperature(self.hass.states.get(self.sensor))
        )
        self.controller.temperature = temperature
        self.controller.last_report = now if temperature is not None else None
        self.controller.sensor_fault = temperature is None
        self.controller.recovery_started = None
        # Current HA validity gates time advancement; related: history.py predictive held-state slope.
        if temperature is not None:
            self.observation.advance_time(now)
        if temperature is None:
            self.curve_tracker.report_temperature(None, time.time())
            self.observation.report_temperature(None, now)

    def _apply_learned_prediction(self, decision: Decision, now: float) -> Decision:
        """Apply learned early-start and curve-aware cutoff inside safety bounds."""
        temperature = self.controller.temperature
        if temperature is None:
            return decision

        # Aim residual cutoff/wait at the AUTO upper threshold; related: controller.py.
        residual_target = self.controller.target + self.controller.settings.hot_tolerance
        # A pending delayed response takes priority over predictive ON; related: off_response.py.
        if self.actuator.observed is False and decision.state in ("IDLE", "HEATING"):
            learned_wait = self._wait_after_off(now, "existing")
            if learned_wait is not None:
                return learned_wait

        # Both control paths share full-delay cooling evidence; related: curve_learning.py, switch.py.
        if self.actuator.observed is False:
            predicted = self._predictive_start(decision, now)
            if predicted.state == "PREDICTIVE_ON":
                return predicted

        if decision.state != "HEATING":
            return decision
        if self.actuator.observed is False:
            learned_wait = self._wait_after_off(now, "existing")
            if learned_wait is not None:
                return learned_wait
            # Bound residual waiting to this observed coast; related: history.py.
            off_at = self.observation.off_at
            off_temperature = self.observation.off_temperature
            peak_delay = self.thermal_model.metrics["peak_delay"]["mean"]
            estimate = self.thermal_model.metrics["residual_rise"]["mean"]
            confidence = self.thermal_model.confidence("residual_rise")
            if (off_at is not None and off_temperature is not None
                    and peak_delay is not None and now < off_at + peak_delay * 60
                    and estimate is not None and confidence >= 0.25
                    and not self.thermal_model.off_response_profiles):
                # Confidence gates use; it must not shrink the physical residual rise.
                # Related: off_response.py and the delayed-response restart guard.
                predicted_peak = off_temperature + estimate
                if predicted_peak >= residual_target:
                    return Decision(False, "PREDICTIVE_WAIT", off_at + peak_delay * 60)
            return decision
        if (self.actuator.observed is not True
                or now - self.actuator.changed_at < self.controller.settings.minimum_on_time):
            return decision
        # Predict OFF response from slope and learned equivalent time; related: off_response.py.
        profile = self.observation.heating_profile(now, self.controller.settings.sensor_timeout)
        if profile is None:
            return decision
        prediction = self.thermal_model.predict_off_response(
            profile[0], self.observation.temperature_slope,
            context=self.observation.off_context(now),
            max_peak_wait_minutes=self.controller.settings.peak_observation_hours * 60,
        )
        if prediction is None:
            return decision
        predicted_peak = temperature + prediction.rise + self.prediction_bias["existing"]
        self.off_prediction = {
            "model": "existing", "predicted_peak": predicted_peak,
            "peak_minutes": prediction.peak_minutes,
            "confidence": self._prediction_confidence("existing")[0],
            "comparison_count": self._prediction_confidence("existing")[1],
            "model_confidence": prediction.confidence,
            # Preserve the actual predictor's trajectory, never synthesize a display curve.
            # Related: off_response.py and frontend/panel.js forecast display gating.
            "trajectory": list(prediction.points), "generated_at": time.time(),
            "temperature": temperature, "accepted_cycles": self.thermal_model.accepted_cycles,
        }
        if predicted_peak < residual_target:
            return decision
        return Decision(False, "PREDICTIVE_OFF")

    # Publish the actual ON evidence without changing the decision; related: curve_learning.py, climate.py, frontend/panel.js.
    def _predictive_start(self, decision: Decision, now: float) -> Decision:
        """Use continuous cooling evidence over the full response delay; related: climate.py, switch.py."""
        threshold = self.controller.target - self.controller.settings.cold_tolerance
        info = {"status": "insufficient_data", "predicted_minimum": None, "threshold": threshold}
        self.start_prediction = info
        if self.prediction_mode == "eco":
            info["status"] = "disabled"
            return decision
        if decision.state not in ("IDLE", "HEATING") or now < self._minimum_off_deadline():
            info["status"] = "blocked"
            return decision
        if self.curve_store is None or self._curve_storage_failed:
            info["reason"] = "learning_unavailable"
            return decision
        if self.controller.temperature is None:
            info["reason"] = "temperature_unavailable"
            return decision
        # Use only the confirmed Peak of this continuous OFF period; related: curve_learning.py.
        info["reason"] = "peak_unconfirmed"
        cycle = self.curve_tracker.cycle
        if cycle is not None:
            if cycle.invalid_reason:
                info["reason"] = "observation_invalid"
                return decision
            off_at, peak_at = cycle.off_at, cycle.peak_at
        else:
            off_at = self.curve_tracker.last_off_at
            comparison = self.last_peak_comparison or {}
            recorded_off = comparison.get("off_at")
            if off_at is None or recorded_off is None or abs(off_at - recorded_off) > 2:
                return decision
            peak_at = comparison.get("peak_at")
        wall_now = time.time()
        if off_at is None or peak_at is None or not off_at <= peak_at <= wall_now:
            return decision
        model = self.curve_store.model
        delay = model.response_delay_minutes("PREDICTIVE_WARM_HEATING")
        if delay is None:
            info["reason"] = "response_delay_missing"
            return decision
        # Use the lowest point of one fully covered curve; related: curve_learning.py, frontend/panel.js.
        elapsed = (wall_now - peak_at) / 60
        outdoor_group = model.outdoor_bucket(self._optional_temperature(self.outdoor_sensor, now))
        info.update(response_delay_minutes=delay, outdoor_group=outdoor_group)
        prediction = (model.predict_cooling(elapsed, delay, outdoor_group=outdoor_group, lowest=True)
                      if outdoor_group is not None else None)
        source = "outdoor" if prediction is not None else "global"
        if prediction is None:
            prediction = model.predict_cooling(elapsed, delay, lowest=True)
        if prediction is None:
            info["reason"] = "cooling_coverage_missing"
            return decision
        delta, layers = prediction
        minimum = self.controller.temperature + delta
        start = delta < 0 and minimum <= threshold
        info.pop("reason")
        info.update(predicted_minimum=minimum, cooling_delta=delta, cooling_source=source,
                    cooling_layers=list(layers),
                    status="no_cooling" if delta >= 0 else "start" if start else "waiting")
        return Decision(True, "PREDICTIVE_ON") if start else decision

    def snapshot(self) -> dict:
        return {
            "schema_version": 1, "target": self.controller.target,
            "mode": self.controller.mode, "faults": sorted(self.controller.faults),
            "preset": self.preset,
            "prediction_mode": self.prediction_mode,
            "sunrise_enabled": self.sunrise_enabled,
            "sunrise_start": self.sunrise_start.isoformat(),
            "sunrise_end": self.sunrise_end.isoformat(),
            "schedule_enabled": self.schedule_enabled,
            "schedule_signature": format_slots(self.schedule_slots),
            "schedule_last_fire": self._schedule_last_fire,
            "schedule_override_until": self.schedule_override_until,
            "last_peak_comparison": self.last_peak_comparison,
            "last_cooling_prediction": self.last_cooling_prediction,
            "prediction_bias": dict(self.prediction_bias),
            "additive_feedback": {"bias": self.additive_feedback["bias"], "errors": list(self.additive_feedback["errors"])},
            "hybrid_feedback": {"bias": self.hybrid_feedback["bias"], "errors": list(self.hybrid_feedback["errors"])},
            "prediction_errors": {model: list(values) for model, values in self.prediction_errors.items()},
            "last_off_prediction": self.last_off_prediction,
            "learning_reset_pending": self._learning_reset_pending,
            "preset_temperature": (
                self.controller.settings.home_temperature if self.preset == "home"
                else self.controller.settings.away_temperature
            ),
        }

    def subscribe(self, listener: Callable[[], None]) -> Callable[[], None]:
        self._listeners.add(listener)
        return lambda: self._listeners.discard(listener)

    def _notify(self) -> None:
        for listener in tuple(self._listeners):
            listener()

    # Serialize a per-entry learning reset with lifecycle persistence; related: button.py, storage.py, curve_storage.py.
    @property
    def can_reset_learning(self) -> bool:
        return (self.started and not self._closed and not self.controller.stopping
                and not self._learning_reset_in_progress and self.actuator.observed is False
                and self.actuator.pending is None and not self.actuator.busy)

    async def async_reset_learning(self) -> None:
        if self._learning_reset_in_progress:
            raise ValueError("A learning reset is already running")
        async with self._learning_reset_lock:
            if not self.can_reset_learning:
                raise ValueError("Wait for confirmed heater OFF and for pending commands to finish")
            if self._curve_storage_failed and self.curve_store is None:
                raise OSError("Curve storage is unavailable")
            self._learning_reset_in_progress = True
            self._learning_reset_pending = True
            self._notify()
            try:
                await self.store.save_reset_state(self.snapshot())
                await self._finish_learning_reset()
                _LOGGER.info("%s learning reset completed", self.heater)
            except Exception as err:
                _LOGGER.error("%s learning reset could not complete (%s)", self.heater, type(err).__name__)
                raise
            finally:
                self._learning_reset_in_progress = False
                self.evaluate()

    async def _finish_learning_reset(self) -> None:
        """Resume idempotently after an interrupted reset; related: storage.py."""
        if self._curve_storage_failed and self.curve_store is None:
            raise OSError("Curve storage is unavailable")
        if self._curve_tasks:
            await asyncio.gather(*tuple(self._curve_tasks), return_exceptions=True)
        if self.curve_store is not None:
            await self.curve_store.reset()
        await self.learning_store.remove()

        self.thermal_model = ThermalLearningModel()
        self._off_calibration.clear()
        self.observation = ThermalObservation(max_report_gap=self.controller.settings.sensor_timeout,
                                              max_peak_wait_seconds=self.peak_observation_seconds)
        self.observation.seed_heater(self.actuator.observed)
        self.curve_tracker = CurveTracker(self.peak_observation_seconds)
        self.curve_tracker.preset = self.preset
        self.curve_tracker.seed(self.actuator.observed, self.controller.temperature, time.time())
        self._curve_storage_failed = False
        self.curve_fallback_reason = None
        self.prediction_bias = {"curve": 0.0, "existing": 0.0}
        self.prediction_errors = {"curve": [], "existing": []}
        self.additive_feedback = {"bias": 0.0, "errors": []}
        self.hybrid_feedback = {"bias": 0.0, "errors": []}
        self.last_peak_comparison = self.last_cooling_prediction = self.last_off_prediction = None
        self._off_predictions.clear()
        self._off_peak_deadlines.clear()
        self._off_prediction_confidences.clear()
        self._off_diagnostic_at = self._off_peak_forecast = None
        self._predictive_stop = None
        self.off_prediction = None
        self._clear_runtime_off_schedule()
        self.heating_prediction_info = {"model": None}

        await self.store.save_reset_state({**self.snapshot(), "learning_reset_pending": False})
        self._learning_reset_pending = False

    def set_target(self, value: float) -> None:
        """A manual target holds until the next schedule boundary; related: climate.py."""
        if self._change_target(value) and self.schedule_enabled and self.preset == "home":
            upcoming = self._schedule_upcoming(time.time())
            self.schedule_override_until = upcoming.at.timestamp() if upcoming else None
        self.evaluate()

    def _change_target(self, value: float) -> bool:
        # Preserve measured coast and OFF comparison across target edits; related: climate.py, curve_learning.py, history.py.
        previous = self.controller.target
        self.controller.set_target(value)
        if self.controller.target == previous:
            return False
        if self.actuator.observed is not False:
            self.curve_tracker.invalidate("MANUAL_TARGET_CHANGE")
            self.observation.invalidate_cycle(self.actuator.observed)
            self._off_predictions = {}
        self._off_peak_deadlines.clear()
        self._clear_runtime_off_schedule()
        return True

    def set_mode(self, mode: str) -> None:
        if self.controller.stopping:
            raise ValueError("The integration is stopping; retry after reload")
        previous_mode = self.controller.mode
        if mode != previous_mode:
            if self.actuator.observed is not False:
                self.curve_tracker.invalidate("MANUAL_MODE_CHANGE")
            self._off_predictions = {}
            self._clear_runtime_off_schedule()
        self._read_current_temperature(self.hass.loop.time())
        had_faults = bool(self.controller.faults)
        self.controller.set_mode(mode, self.hass.loop.time(), self.actuator.observed, self.actuator.changed_at)
        if had_faults and mode != "off":
            # An explicit resume cleared the latched faults and starts a new late-ON count.
            self._late_on_count = 0
        if mode == "off":
            self._off_transition_pending = (
                self._off_transition_pending or self.actuator.observed is True
                or (self.actuator.busy and self.actuator.desired)
            )
            self.actuator.request(False, retry=True)
        elif (((mode == "auto" and previous_mode != "auto") or previous_mode == "off")
                and self.actuator.observed is not False):
            self.controller.startup_off_seen = False
            self.observation.invalidate_cycle(self.actuator.observed)
            self.actuator.request(False, retry=True)
        if mode != "off":
            # Explicit control resumption ends cancellation-only OFF protection.
            self._off_transition_pending = False
        _LOGGER.info("%s requested HVAC mode: %s", self.heater, mode)
        self.evaluate()

    def set_preset(self, preset: str) -> None:
        """Select HOME/AWAY target using configured preset temperatures."""
        if preset not in ("home", "away"):
            raise ValueError("Preset must be home or away")
        if self.controller.stopping:
            raise ValueError("The integration is stopping; retry after reload")
        if preset != self.preset:
            self.curve_tracker.set_preset(preset, time.time())
            self.observation.invalidate_cycle(self.actuator.observed)
            self._off_predictions = {}
        previous_target = self.controller.target
        self.preset = preset
        target = (self.controller.settings.home_temperature if preset == "home"
                  else self.controller.settings.away_temperature)
        self.schedule_override_until = None
        # Returning HOME resumes the active slot instead of the fixed HOME temperature.
        active = (active_slot(self.schedule_slots, self._schedule_now(time.time()))
                  if preset == "home" and self.schedule_enabled else None)
        if active is not None:
            target = active.slot.temperature
            self._schedule_last_fire = active.at.timestamp()
        self.controller.set_target(target)
        if self.controller.target != previous_target:
            # Recalculate the reservation for the new preset target; related: _runtime_cutoff_decision.
            self._clear_runtime_off_schedule()
        self.evaluate()

    def set_prediction_mode(self, mode: str) -> None:
        """Apply a selected predictive start strength; related: select.py, storage.py."""
        if mode not in PREDICTION_MODES:
            raise ValueError("Prediction mode must be eco, balanced or comfort")
        if self.controller.stopping:
            raise ValueError("The integration is stopping; retry after reload")
        self.prediction_mode = mode
        self.evaluate()

    def set_peak_observation_hours(self, hours: int) -> None:
        """Update the peak observation horizon without discarding the active cycle."""
        if (isinstance(hours, bool) or not isinstance(hours, int)
                or not MIN_PEAK_OBSERVATION_HOURS <= hours <= MAX_PEAK_OBSERVATION_HOURS):
            raise ValueError("Peak observation must be between 1 and 12 hours")
        if self.controller.stopping:
            raise ValueError("The integration is stopping; retry after reload")
        if self.controller.settings.peak_observation_hours == hours:
            return
        self.controller.settings = replace(
            self.controller.settings, peak_observation_hours=hours
        )
        self.peak_observation_seconds = hours * 3600
        self.observation.max_peak_wait_seconds = self.peak_observation_seconds
        self.curve_tracker.max_peak_wait_seconds = self.peak_observation_seconds
        if self.curve_store is not None:
            self.curve_store.max_peak_wait_minutes = hours * 60
            self.curve_store.model.max_peak_wait_minutes = hours * 60
        self.evaluate()
        self._notify()

    async def async_stop(self) -> bool:
        """Keep fault monitoring alive if a normal unload cannot confirm OFF."""
        if not self.started or self._closed:
            return True
        self.controller.stopping = True
        self.actuator.request(False, retry=True)
        self.evaluate()
        stopped = await self.actuator.wait()
        if not stopped:
            self.controller.stopping = False
            self.evaluate()
            return False
        self.curve_tracker.close_incomplete(time.time(), "RELOAD_OR_SHUTDOWN")
        self._queue_curve_results()
        await self._persist()
        # State events may arrive while storage awaits disk I/O. Do not detach
        # monitoring if a new ON or pending OFF appeared during that await.
        if self.actuator.observed is not False or self.actuator.busy:
            self.controller.stopping = False
            self.evaluate()
            return False
        await self._close()
        return True

    async def _persist(self) -> None:
        """Flush intent and learned model independently without masking safe OFF."""
        async with self._learning_reset_lock:
            stores = [(self.store, self.snapshot(), "thermostat")]
            if not self._learning_reset_pending:
                stores.append((self.learning_store, self.thermal_model.snapshot(), "thermal model"))
            for store, data, label in stores:
                try:
                    await store.save(data)
                except Exception as err:
                    _LOGGER.error("Could not persist %s (%s)", label, type(err).__name__)
            if self._curve_tasks:
                await asyncio.gather(*tuple(self._curve_tasks), return_exceptions=True)

    async def _close(self) -> None:
        self._closed = True
        self.started = False
        for handle in (self._timer, self._queued):
            if handle is not None:
                handle.cancel()
        self._timer = self._queued = None
        for unsub in self._unsubs:
            unsub()
        self._unsubs.clear()
        if self._stop_unsub is not None:
            self._stop_unsub()
            self._stop_unsub = None
        for handle in self._heater_hold.values():
            handle.cancel()
        self._heater_hold.clear()
        await self.actuator.close()

    async def _shutdown(self, event) -> None:
        """Bound best-effort OFF during HA shutdown and stop all callbacks."""
        # HA already removed this one-time listener before calling it.
        self._stop_unsub = None
        try:
            async with asyncio.timeout(15):
                await self.async_stop()
        except TimeoutError:
            _LOGGER.error("HA shutdown ended before heater OFF was confirmed")
        finally:
            try:
                self.curve_tracker.close_incomplete(time.time(), "HA_SHUTDOWN")
                self._queue_curve_results()
                await self._persist()
            finally:
                await self._close()
