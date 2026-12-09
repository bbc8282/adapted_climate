"""Observe bounded temperature history and heater cycles; related: runtime.py and sensor.py."""

from collections import deque
from dataclasses import dataclass
from math import isfinite

from .off_response import MAX_OFF_PEAK_MINUTES, valid_context
from .const import DEFAULT_PEAK_OBSERVATION_HOURS


HISTORY_SECONDS = 24 * 60 * 60
HISTORY_MAX_POINTS = 4096
SLOPE_WINDOW_SECONDS = 45 * 60
SLOPE_SAMPLE_SECONDS = 5 * 60
SLOW_REPORT_SECONDS = 5 * 60
SLOW_REPORT_POINTS = 5
MIN_SLOPE_SPAN_SECONDS = 10 * 60
RESPONSE_SLOPE_THRESHOLD = 0.1
CURVE_STEP_SECONDS = 10 * 60
CURVE_MAX_MINUTES = 24 * 60
MAX_PEAK_WAIT_SECONDS = MAX_OFF_PEAK_MINUTES * 60
# Confirm measured cooling, not elapsed time or tiny jitter; related: curve_learning.py, runtime.py.
PEAK_CONFIRM_DROP = 0.2
PEAK_CONFIRM_REPORTS = 2
PEAK_CONFIRM_EXTRA_DROP = 0.1
# The decline must be held this long: a sensor that swings 0.3 C within minutes otherwise
# confirms a "peak" minutes after OFF. Related: curve_learning.py, curve_storage.py.
PEAK_CONFIRM_PERSIST_SECONDS = 15 * 60
# Plateau at the observation limit: the maximum must be this old and the last interval
# must not lie higher than the one before it. Related: curve_learning.py CurveTracker.advance.
PLATEAU_MIN_AGE_SECONDS = 60 * 60
PLATEAU_MAX_RISE = 0.05
PEAK_METHOD_FALL = "fall"
PEAK_METHOD_PLATEAU = "plateau"


def held_mean(reports, start: float, end: float) -> float | None:
    """Time-weighted mean of held (timestamp, temperature) reports over [start, end].

    Reports are a step function: each value holds until the next report. Returns None
    when the interval is empty or starts before the first report.
    """
    if not reports or end <= start or reports[0][0] > start:
        return None
    total = 0.0
    for index, (at, value) in enumerate(reports):
        until = reports[index + 1][0] if index + 1 < len(reports) else end
        low, high = max(at, start), min(until, end)
        if high > low:
            total += value * (high - low)
        if until >= end:
            break
    return total / (end - start)


def plateau_evidence(reports, off_at: float, end: float, peak_at: float | None,
                     peak_temperature: float | None, responded: bool) -> dict:
    """Decide at the observation limit whether the observed maximum can stand as the peak.

    No fall was confirmed, so the rise must be shown to be over another way: the heating
    produced a measurable response, no report reached the maximum again during the final
    PLATEAU_MIN_AGE_SECONDS, and the held mean of that final interval is not more than
    PLATEAU_MAX_RISE above the mean of the equally long interval before it. A reference
    that is still climbing fails the age test (its maximum is recent) or the rise test.
    ``reports`` are held (timestamp, temperature) pairs from OFF onward.
    Related: curve_learning.py, curve_storage.py peak_confirmation evidence.
    """
    evidence = {
        "accepted": False, "reason": None,
        "minimum_peak_age_minutes": PLATEAU_MIN_AGE_SECONDS / 60,
        "maximum_rise_c": PLATEAU_MAX_RISE,
        "peak_age_minutes": None, "final_mean": None, "previous_mean": None, "rise_c": None,
    }
    if peak_at is None or peak_temperature is None or not isfinite(end) or peak_at < off_at:
        evidence["reason"] = "NO_PEAK_CANDIDATE"
        return evidence
    evidence["peak_age_minutes"] = (end - peak_at) / 60
    if not responded:
        evidence["reason"] = "NO_HEATING_RESPONSE"
        return evidence
    if end - off_at < 2 * PLATEAU_MIN_AGE_SECONDS:
        evidence["reason"] = "OBSERVATION_TOO_SHORT"
        return evidence
    if end - peak_at < PLATEAU_MIN_AGE_SECONDS:
        evidence["reason"] = "PEAK_TOO_RECENT"
        return evidence
    held = [(at, value) for at, value in reports if at <= end]
    final = held_mean(held, end - PLATEAU_MIN_AGE_SECONDS, end)
    previous = held_mean(held, end - 2 * PLATEAU_MIN_AGE_SECONDS, end - PLATEAU_MIN_AGE_SECONDS)
    if final is None or previous is None or not isfinite(final) or not isfinite(previous):
        evidence["reason"] = "INSUFFICIENT_REPORTS"
        return evidence
    evidence.update(final_mean=final, previous_mean=previous, rise_c=final - previous)
    if final - previous > PLATEAU_MAX_RISE + 1e-9:
        evidence["reason"] = "STILL_RISING"
        return evidence
    evidence["accepted"] = True
    return evidence


@dataclass
class PeakTracker:
    """Confirm a 0.2 C fall, then a later report another 0.1 C below that first fall.

    The extra fall is measured from the first qualifying report, not between adjacent
    reports: averaged multi-sensor rooms move in 0.01-0.05 C steps, so a 0.1 C fall
    between two consecutive reports almost never happens on a slow floor coast.
    The decline must also have been held for PEAK_CONFIRM_PERSIST_SECONDS: every report
    since the first qualifying one stayed 0.2 C below the maximum. One report back inside
    that band restarts the decline, so swings of a few minutes cannot confirm.
    Related: curve_learning.py.
    """

    off_at: float
    peak_at: float
    peak_temperature: float
    trough_temperature: float
    responded: bool = False
    decline_at: float | None = None
    previous_temperature: float | None = None
    previous_at: float | None = None
    decline_reports: int = 0
    confirmation_extra_drop: float | None = None
    decline_temperature: float | None = None
    confirmation_persist_seconds: float | None = None

    def report(self, temperature: float, now: float) -> bool:
        """Ignore small dips and duplicate reports; retain the last actual maximum timestamp."""
        if self.previous_at is not None and now <= self.previous_at:
            return False
        if not isfinite(temperature) or not isfinite(now):
            self.decline_at, self.decline_reports = None, 0
            self.confirmation_extra_drop = None
            self.confirmation_persist_seconds = None
            return False
        self.trough_temperature = min(self.trough_temperature, temperature)
        if (temperature - self.trough_temperature >= 0.1 - 1e-9
                and now - self.off_at >= MIN_SLOPE_SPAN_SECONDS):
            self.responded = True
        if temperature >= self.peak_temperature:
            self.peak_at, self.peak_temperature = now, temperature
            self.decline_at = None
            self.decline_reports = 0
            self.confirmation_extra_drop = None
            self.confirmation_persist_seconds = None
        elif self.responded and self.peak_temperature - temperature >= PEAK_CONFIRM_DROP - 1e-9:
            # A later distinct real report must sit a further 0.1 C below the first qualifying
            # fall; repeating the same low value never confirms. The anchor stays put while the
            # temperature remains in the decline zone, so slow averaged declines accumulate.
            # The zone must also have been held for the persistence time, measured from the
            # first qualifying report; a report that arrives earlier waits for a later one.
            # Related: curve_storage.py retained confirmation evidence and diagnostic_snapshot phase.
            if (self.decline_reports >= 1 and self.decline_temperature is not None
                    and self.decline_at is not None):
                extra_drop = self.decline_temperature - temperature
                held = now - self.decline_at
                if (extra_drop >= PEAK_CONFIRM_EXTRA_DROP - 1e-9
                        and held >= PEAK_CONFIRM_PERSIST_SECONDS - 1e-6):
                    self.decline_reports = PEAK_CONFIRM_REPORTS
                    self.confirmation_extra_drop = extra_drop
                    self.confirmation_persist_seconds = held
            else:
                self.decline_at, self.decline_reports = now, 1
                self.decline_temperature = temperature
                self.confirmation_extra_drop = None
                self.confirmation_persist_seconds = None
        else:
            self.decline_at = None
            self.decline_reports = 0
            self.confirmation_extra_drop = None
            self.confirmation_persist_seconds = None
        self.previous_at, self.previous_temperature = now, temperature
        return self.decline_reports >= PEAK_CONFIRM_REPORTS


@dataclass(frozen=True)
class TemperatureSample:
    """One valid temperature report with a monotonic timestamp."""

    timestamp: float
    temperature: float


@dataclass(frozen=True)
class CompletedCycle:
    """Observed values from one complete heating and post-heating coast."""

    response_delay_minutes: float | None
    residual_rise: float
    peak_delay_minutes: float
    heating_rate_c_per_hour: float | None = None
    # Normalized elapsed-minute/temperature-rise pairs; related: thermal_model.py.
    response_curve: tuple[tuple[float, float], ...] | None = None
    coast_curve: tuple[tuple[float, float], ...] | None = None
    heating_duration_minutes: float | None = None
    slope_at_off: float | None = None
    curvature_at_off: float | None = None
    peak_temperature: float | None = None
    off_context: dict | None = None
    # "fall" (confirmed decline) or "plateau" (accepted at the observation limit).
    peak_method: str = PEAK_METHOD_FALL


class TemperatureHistory:
    """Keep a bounded rolling history and calculate robust window regression."""

    def __init__(self, *, retention: float = HISTORY_SECONDS, max_points: int = HISTORY_MAX_POINTS) -> None:
        self._retention = retention
        self._max_points = max_points
        self._samples: deque[TemperatureSample] = deque()

    @property
    def samples(self) -> tuple[TemperatureSample, ...]:
        """Return an immutable snapshot for diagnostics and tests."""
        return tuple(self._samples)

    def clear(self) -> None:
        """Discard observations across a sensor interruption."""
        self._samples.clear()

    def add(self, timestamp: float, temperature: float) -> bool:
        """Append a finite in-order report, pruning by age and maximum count."""
        if (not isfinite(timestamp) or not isfinite(temperature)
                or (self._samples and timestamp < self._samples[-1].timestamp)):
            return False
        self._samples.append(TemperatureSample(timestamp, temperature))
        cutoff = timestamp - self._retention
        while self._samples and self._samples[0].timestamp < cutoff:
            self._samples.popleft()
        while len(self._samples) > self._max_points:
            self._samples.popleft()
        return True

    def slope(
        self, now: float, *, window: float = SLOPE_WINDOW_SECONDS,
        since: float | None = None, adaptive_reports: bool = False, held_states: bool = False,
    ) -> float | None:
        """Return least-squares slope in °C/hour; require 3 points over 10 minutes."""
        # Resample held valid state only for predictive slopes; actual cycle regressions stay independent.
        # Related: runtime.py, curve_learning.py, test_history.py.
        eligible = [
            sample for sample in self._samples
            if sample.timestamp <= now
            and (since is None or sample.timestamp >= since)
        ]
        cutoff = now - window
        if held_states:
            points = []
            if eligible:
                # Anchor the grid to now so wall-clock and monotonic callers have identical relative windows.
                lower = max(cutoff, eligible[0].timestamp)
                first = now - int((now - lower) // SLOPE_SAMPLE_SECONDS) * SLOPE_SAMPLE_SECONDS
                cursor = 0
                held = None
                timestamp = first
                while timestamp <= now:
                    while cursor < len(eligible) and eligible[cursor].timestamp <= timestamp:
                        held = eligible[cursor].temperature
                        cursor += 1
                    if held is not None:
                        points.append(TemperatureSample(timestamp, held))
                    timestamp += SLOPE_SAMPLE_SECONDS
        else:
            slow_reports = (adaptive_reports and len(eligible) >= 2
                            and eligible[-1].timestamp - eligible[-2].timestamp > SLOW_REPORT_SECONDS)
            points = (eligible[-SLOW_REPORT_POINTS:] if slow_reports else
                      [sample for sample in eligible if sample.timestamp >= cutoff])
        if len(points) < 3 or points[-1].timestamp - points[0].timestamp < MIN_SLOPE_SPAN_SECONDS:
            return None
        origin = points[0].timestamp
        xs = [sample.timestamp - origin for sample in points]
        ys = [sample.temperature for sample in points]
        x_mean = sum(xs) / len(xs)
        y_mean = sum(ys) / len(ys)
        denominator = sum((x - x_mean) ** 2 for x in xs)
        if denominator == 0:
            return None
        per_second = sum((x - x_mean) * (y - y_mean) for x, y in zip(xs, ys)) / denominator
        result = per_second * 3600
        return result if isfinite(result) else None


class ThermalObservation:
    """Track heater response and residual rise without feeding the controller."""

    def __init__(self, *, max_report_gap: float = 15 * 60,
                 max_peak_wait_seconds: float = DEFAULT_PEAK_OBSERVATION_HOURS * 3600) -> None:
        self.history = TemperatureHistory()
        self.max_report_gap = max_report_gap
        self.max_peak_wait_seconds = max_peak_wait_seconds
        self.heater_state: bool | None = None
        self.heating_started: float | None = None
        self._response_delay_minutes: float | None = None
        self._heating_rate_c_per_hour: float | None = None
        # Keep one bounded ON trace for the learned nonlinear curve; related: thermal_model.py.
        self._on_samples: list[TemperatureSample] = []
        self._on_start_temperature: float | None = None
        self._on_curve_overflow = False
        self._off_curve: tuple[tuple[float, float], ...] | None = None
        self._off_duration_minutes: float | None = None
        self._slope_at_off: float | None = None
        self._last_valid_slope: float | None = None
        self._curvature_at_off: float | None = None
        self._coast_samples: list[TemperatureSample] = []
        self._coast_overflow = False
        self.off_at: float | None = None
        self._off_temperature: float | None = None
        self._peak_temperature: float | None = None
        self._peak_at: float | None = None
        self.last_cycle: CompletedCycle | None = None
        self.completed_cycles = 0
        # Preserve cycle boundary conditions through coast; related: off_response.py, runtime.py.
        self._last_off_at: float | None = None
        self._start_context: dict | None = None
        self._off_context: dict | None = None
        self._peak_tracker: PeakTracker | None = None
        self._slope_now: float | None = None

    def advance_time(self, now: float) -> None:
        """Move predictive slope time without creating reports or confirming Peak; related: runtime.py."""
        if isfinite(now):
            self._slope_now = now

    def off_context(self, now: float) -> dict | None:
        """Snapshot observable state for condition matching, without synthetic reports."""
        if (not isfinite(now) or self._start_context is None or self._on_start_temperature is None
                or not self._on_samples or self._on_samples[-1].timestamp > now):
            return None
        context = {**self._start_context,
                   "on_delta": self._on_samples[-1].temperature - self._on_start_temperature}
        return context if valid_context(context) else None

    @property
    def response_observed(self) -> bool:
        """Share ON response confirmation with curve tracking; related: runtime.py, curve_learning.py."""
        return self._response_delay_minutes is not None

    @property
    def phase(self) -> str:
        """Expose measured observation progress without advancing it; related: diagnostics.py."""
        if self.heating_started is not None:
            return "heating_response" if self.response_observed else "heating_delay"
        if self._peak_tracker is not None:
            if self._peak_tracker.decline_at is not None:
                return "peak_confirming"
            return "residual_rising" if self._peak_tracker.responded else "response_wait"
        if self.heater_state is False and self.last_cycle is not None:
            slope = self.temperature_slope
            if slope is not None and slope < 0:
                return "cooling"
        return "idle"

    @property
    def temperature_slope(self) -> float | None:
        """Predictive 45-minute slope over held five-minute states; related: runtime.py, curve_learning.py."""
        if not self.history.samples:
            return None
        return self.history.slope(
            max(self.history.samples[-1].timestamp, self._slope_now or self.history.samples[-1].timestamp),
            held_states=True,
        )

    @property
    def display_temperature_slope(self) -> float | None:
        """Retain the last measurable slope for Recorder plots; related: sensor.py."""
        slope = self.temperature_slope
        if slope is not None:
            self._last_valid_slope = slope
        return self._last_valid_slope

    @property
    def temperature_curvature(self) -> float | None:
        """Estimate acceleration from two disjoint 45-minute regressions in °C/h²."""
        if self.heating_started is None or not self.history.samples:
            return None
        now = self.history.samples[-1].timestamp
        if now - self.heating_started < 90 * 60:
            return None
        older = self.history.slope(now - 45 * 60, since=max(self.heating_started, now - 90 * 60))
        recent = self.history.slope(now, since=now - 45 * 60)
        if older is None or recent is None:
            return None
        return (recent - older) / 0.75

    def heating_profile(self, now: float, max_age: float) -> tuple[float, float, float | None] | None:
        """Keep valid held temperatures usable; runtime.py validates HA state before prediction.

        Retain max_age for caller compatibility; report silence does not invalidate a profile.
        Related: runtime.py, test_history.py, test_runtime.py.
        """
        if (self.heating_started is None or self._on_start_temperature is None
                or not self._on_samples):
            return None
        elapsed = (now - self.heating_started) / 60
        rise = self._on_samples[-1].temperature - self._on_start_temperature
        halfway = self.heating_started + (now - self.heating_started) / 2
        half_rise = None
        for left, right in zip(self._on_samples, self._on_samples[1:]):
            if left.timestamp <= halfway <= right.timestamp and right.timestamp > left.timestamp:
                fraction = (halfway - left.timestamp) / (right.timestamp - left.timestamp)
                half_rise = left.temperature + fraction * (right.temperature - left.temperature)
                half_rise -= self._on_start_temperature
                break
        return elapsed, rise, half_rise

    @property
    def off_temperature(self) -> float | None:
        """Expose this coast's OFF baseline for runtime.py residual prediction."""
        return self._off_temperature if self.off_at is not None else None

    @property
    def peak_temperature(self) -> float | None:
        """Current post-OFF peak while waiting for a stable decline."""
        return self._peak_temperature if self.off_at is not None else None

    def seed_heater(self, state: bool | None) -> None:
        """Set startup baseline without treating an interrupted cycle as complete."""
        self.heater_state = state
        self.heating_started = None
        self._response_delay_minutes = None
        self._heating_rate_c_per_hour = None
        self._clear_on_curve()
        self._clear_coast()
        self._last_off_at = None

    def invalidate_cycle(self, state: bool | None) -> None:
        """Exclude manual heater changes from measured controlled cycles."""
        self.heater_state = state
        self._abort_active_cycle()
        self._last_off_at = None

    def report_temperature(self, temperature: float | None, now: float) -> None:
        """Preserve cycles across report silence; reject invalid reports without adding held samples.

        max_report_gap remains accepted for compatibility, not a sensor-validity gate.
        Related: runtime.py current-state validation, PeakTracker, test_history.py.
        """
        self.advance_time(now)
        if temperature is None or not isfinite(temperature):
            self.history.clear()
            self._abort_active_cycle()
            return
        if not self.history.add(now, temperature):
            self.history.clear()
            self._abort_active_cycle()
            return
        if self.heater_state is True and self.heating_started is not None:
            self._record_on_sample(now, temperature)
            if self._response_delay_minutes is None:
                slope = self.history.slope(now, since=self.heating_started)
                if slope is not None and slope >= RESPONSE_SLOPE_THRESHOLD:
                    self._response_delay_minutes = (now - self.heating_started) / 60
        elif self.heater_state is False and self.off_at is not None:
            if now - self.off_at >= self.max_peak_wait_seconds:
                # No fall was confirmed in time. Keep the maximum only when the reports up to
                # the limit show that the rise is over; related: plateau_evidence, curve_learning.py.
                tracker = self._peak_tracker
                if (tracker is not None and not self._coast_overflow
                        and self._peak_at is not None and self._peak_at >= self.off_at
                        and plateau_evidence(
                            [(sample.timestamp, sample.temperature) for sample in self._coast_samples],
                            self.off_at, self.off_at + self.max_peak_wait_seconds,
                            self._peak_at, self._peak_temperature, tracker.responded)["accepted"]):
                    self._complete_cycle(PEAK_METHOD_PLATEAU)
                self._clear_coast()
                return
            # Confirm the observed peak only after sustained cooling; related: curve_learning.py.
            if not self._coast_samples or now > self._coast_samples[-1].timestamp:
                if len(self._coast_samples) < HISTORY_MAX_POINTS:
                    self._coast_samples.append(TemperatureSample(now, temperature))
                else:
                    self._coast_overflow = True
            tracker = self._peak_tracker
            confirmed = tracker is not None and tracker.report(temperature, now)
            if tracker is not None:
                self._peak_temperature, self._peak_at = tracker.peak_temperature, tracker.peak_at
                if self._response_delay_minutes is None and tracker.responded:
                    self._response_delay_minutes = self._off_duration_minutes + (now - self.off_at) / 60
            if confirmed and self._peak_at >= self.off_at and not self._coast_overflow:
                self._complete_cycle(PEAK_METHOD_FALL)
                self._clear_coast()

    def _complete_cycle(self, method: str) -> None:
        """Publish the coast as one completed cycle; the caller clears the coast state."""
        self.last_cycle = CompletedCycle(
            response_delay_minutes=self._response_delay_minutes,
            residual_rise=max(0.0, self._peak_temperature - self._off_temperature),
            peak_delay_minutes=(self._peak_at - self.off_at) / 60,
            heating_rate_c_per_hour=self._heating_rate_c_per_hour,
            response_curve=self._off_curve,
            coast_curve=self._build_coast_curve(),
            heating_duration_minutes=self._off_duration_minutes,
            slope_at_off=self._slope_at_off,
            curvature_at_off=self._curvature_at_off,
            peak_temperature=self._peak_temperature,
            off_context=self._off_context,
            peak_method=method,
        )
        self.completed_cycles += 1

    def observe_heater(self, state: bool | None, now: float, temperature: float | None) -> None:
        """Track confirmed switch edges; unknown states abort partial cycles."""
        self.advance_time(now)
        previous = self.heater_state
        if state is None:
            self._abort_active_cycle()
            self._clear_coast()
            self.heater_state = None
            self._last_off_at = None
            return
        if state == previous:
            return
        self.heater_state = state
        if state:
            self._clear_coast()
            self.heating_started = now
            self._response_delay_minutes = None
            self._heating_rate_c_per_hour = None
            self._clear_on_curve()
            if temperature is not None and isfinite(temperature):
                self._start_context = {
                    "start_temperature": temperature, "on_delta": 0.0,
                    "pre_slope": self.temperature_slope,
                    "off_minutes": (min(1440.0, max(0.0, (now - self._last_off_at) / 60))
                                    if self._last_off_at is not None else None),
                }
                self._on_start_temperature = temperature
                self._on_samples.append(TemperatureSample(now, temperature))
            return
        self._last_off_at = now
        if self.heating_started is None or temperature is None:
            self._abort_active_cycle()
            return
        self.off_at = now
        self._off_temperature = temperature
        self._peak_temperature = temperature
        self._peak_at = now
        self._heating_rate_c_per_hour = self.history.slope(now, since=self.heating_started)
        self._slope_at_off = self.temperature_slope
        self._curvature_at_off = self.temperature_curvature
        self._record_on_sample(now, temperature)
        self._off_context = self.off_context(now)
        self._peak_tracker = PeakTracker(
            now, now, temperature, temperature, self._response_delay_minutes is not None
        )
        self._off_duration_minutes = (now - self.heating_started) / 60
        self._off_curve = self._build_on_curve(now)
        self._clear_on_curve()
        self.heating_started = None
        self._coast_samples = [TemperatureSample(now, temperature)]
        self._coast_overflow = False

    def _record_on_sample(self, now: float, temperature: float) -> None:
        """Keep only actual reports and confirmed-edge temperatures in the ON trace."""
        if self._on_curve_overflow or self._on_start_temperature is None:
            return
        if self._on_samples and now == self._on_samples[-1].timestamp:
            self._on_samples[-1] = TemperatureSample(now, temperature)
        elif not self._on_samples or now > self._on_samples[-1].timestamp:
            if len(self._on_samples) >= HISTORY_MAX_POINTS:
                self._on_curve_overflow = True
                self._on_samples.clear()
            else:
                self._on_samples.append(TemperatureSample(now, temperature))

    def _build_on_curve(self, off_at: float) -> tuple[tuple[float, float], ...] | None:
        """Interpolate an observed ON trajectory onto a ten-minute elapsed-time grid."""
        points = self._on_samples
        if (self._on_curve_overflow or self._on_start_temperature is None
                or len(points) < 3 or off_at - points[0].timestamp < 30 * 60
                or off_at - points[0].timestamp > CURVE_MAX_MINUTES * 60):
            return None
        end = off_at - points[0].timestamp
        times = list(range(0, int(end), CURVE_STEP_SECONDS)) + [end]
        curve = []
        index = 0
        for elapsed in times:
            at = points[0].timestamp + elapsed
            while index + 1 < len(points) - 1 and points[index + 1].timestamp < at:
                index += 1
            left, right = points[index], points[index + 1]
            if right.timestamp == left.timestamp:
                return None
            fraction = (at - left.timestamp) / (right.timestamp - left.timestamp)
            rise = left.temperature + fraction * (right.temperature - left.temperature)
            curve.append((round(elapsed / 60, 4), round(rise - self._on_start_temperature, 4)))
        return tuple(curve)

    def _clear_on_curve(self) -> None:
        self._on_samples.clear()
        self._on_start_temperature = None
        self._start_context = None
        self._on_curve_overflow = False

    def _build_coast_curve(self) -> tuple[tuple[float, float], ...] | None:
        """Normalize the observed OFF-to-peak trajectory to its total coast rise."""
        if (self.off_at is None or self._peak_at is None or self._off_temperature is None
                or self._peak_temperature is None or self._peak_temperature - self._off_temperature < 0.1
                or self._peak_at <= self.off_at or self._coast_overflow):
            return None
        samples = [point for point in self._coast_samples if point.timestamp <= self._peak_at]
        if len(samples) < 2:
            return None
        duration = self._peak_at - self.off_at
        if duration > CURVE_MAX_MINUTES * 60:
            return None
        times = list(range(0, int(duration), CURVE_STEP_SECONDS)) + [duration]
        result = []
        index = 0
        for elapsed in times:
            at = self.off_at + elapsed
            while index + 1 < len(samples) - 1 and samples[index + 1].timestamp < at:
                index += 1
            left, right = samples[index], samples[index + 1]
            if right.timestamp == left.timestamp:
                return None
            fraction = (at - left.timestamp) / (right.timestamp - left.timestamp)
            rise = left.temperature + fraction * (right.temperature - left.temperature)
            normalized = (rise - self._off_temperature) / (self._peak_temperature - self._off_temperature)
            result.append((round(elapsed / 60, 4), round(normalized, 5)))
        return tuple(result)

    def _abort_active_cycle(self) -> None:
        self.heating_started = None
        self._response_delay_minutes = None
        self._heating_rate_c_per_hour = None
        self._clear_on_curve()
        self._clear_coast()

    def _clear_coast(self) -> None:
        self.off_at = None
        self._off_temperature = None
        self._peak_temperature = None
        self._peak_at = None
        self._off_curve = None
        self._off_duration_minutes = None
        self._slope_at_off = None
        self._curvature_at_off = None
        self._coast_samples.clear()
        self._coast_overflow = False
        self._off_context = None
        self._peak_tracker = None
