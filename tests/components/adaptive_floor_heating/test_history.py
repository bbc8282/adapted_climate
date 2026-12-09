"""Observation-only thermal calculations; related: history.py and runtime.py."""

import unittest

from custom_components.adaptive_floor_heating.history import (
    PEAK_CONFIRM_PERSIST_SECONDS, PLATEAU_MAX_RISE, PLATEAU_MIN_AGE_SECONDS,
    PeakTracker, TemperatureHistory, ThermalObservation, held_mean, plateau_evidence,
)

# One report step in the PeakTracker tests: the minimum time a decline must be held.
STEP = PEAK_CONFIRM_PERSIST_SECONDS


class TemperatureHistoryTests(unittest.TestCase):
    def test_regression_requires_three_reports_and_ten_minutes(self):
        history = TemperatureHistory()
        history.add(0, 20)
        history.add(300, 20.1)
        self.assertIsNone(history.slope(300))
        history.add(700, 20.2)
        self.assertAlmostEqual(history.slope(700), 1.0216216)

    def test_rejects_out_of_order_and_prunes_by_age_and_count(self):
        history = TemperatureHistory(retention=100, max_points=3)
        self.assertTrue(history.add(0, 20))
        self.assertFalse(history.add(-1, 21))
        for timestamp in (10, 20, 30):
            history.add(timestamp, 20)
        self.assertEqual(len(history.samples), 3)
        history.add(200, 20)
        self.assertEqual([sample.timestamp for sample in history.samples], [200])


# Recorded reference changes after a heater OFF, as (seconds after OFF, temperature). Source: Home
# Assistant history of one bedroom, 2026-11/12; the values are the room reference the integration saw.
#
# 2026-11-22 22:03 KST, mean of a boiler-controller sensor (5 s polls, swings of 0.3 C within minutes)
# and a slow room sensor. OFF at 23.86. The 1.3.5 rule confirmed a "peak" of 23.91 after 4.9 minutes
# (0.2 C fall at 279.9 s, 0.1 C more at 294.9 s); the same reference reached 24.97 four hours later.
RECORDED_JITTER_OFF = 23.86
RECORDED_JITTER = (
    (14.9, 23.81), (44.9, 23.86), (129.9, 23.91), (139.9, 23.86), (154.9, 23.81), (169.9, 23.76), (174.9, 23.81), (199.9, 23.86),
    (209.9, 23.91), (234.9, 23.86), (259.9, 23.81), (274.9, 23.76), (279.9, 23.71), (294.9, 23.61), (329.9, 23.56), (339.9, 23.61),
    (349.9, 23.71), (359.9, 23.76), (364.9, 23.81), (374.9, 23.86), (384.9, 23.81), (409.9, 23.76), (419.9, 23.71), (429.9, 23.61),
    (439.9, 23.56), (454.9, 23.61), (479.9, 23.71), (484.9, 23.61), (509.9, 23.56), (512.4, 23.75), (519.9, 23.8), (529.9, 23.9),
    (534.9, 23.95), (544.9, 24), (554.9, 23.95), (559.9, 23.9), (569.9, 23.8), (574.9, 23.75), (609.9, 23.8), (623.5, 23.865),
    (629.9, 23.815), (634.9, 23.865), (639.9, 23.815), (669.9, 23.765), (699.9, 23.815), (719.9, 23.865), (729.9, 23.815), (749.9, 23.765),
    (789.9, 23.815), (799.9, 23.865), (809.9, 23.965), (824.9, 23.865), (834.9, 23.815), (864.9, 23.865), (869.9, 23.965), (874.9, 23.865),
    (909.9, 23.965), (919.9, 23.865), (944.9, 23.815), (959.9, 23.765), (975.1, 23.79), (999.9, 23.84), (1014.9, 23.89), (1024.9, 23.84),
    (1039.9, 23.79), (1054.9, 23.74), (1059.9, 23.79), (1134.9, 23.74), (1159.9, 23.79), (1199.9, 23.74), (1234.9, 23.79), (1254.9, 23.84),
    (1269.9, 23.79), (1274.9, 23.84), (1289.9, 23.79), (1309.9, 23.74), (1314.9, 23.79), (1394.9, 23.84), (1444.9, 23.89), (1479.9, 23.84),
    (1484.9, 23.89), (1494.9, 23.99), (1519.9, 23.89), (1529.9, 23.84), (1559.9, 23.89), (1574.9, 23.84), (1589.9, 23.79), (1639.9, 23.84),
    (1644.9, 23.79), (1649.9, 23.84), (1684.9, 23.89), (1709.9, 23.84), (1719.9, 23.79), (1734.9, 23.74), (1744.9, 23.79), (1779.9, 23.74),
    (1784.9, 23.79), (1794.9, 23.84),
)
# 2026-11-23 22:24 KST, the slow room sensor alone: an ordinary peak (25.49 at 90 min) and a slow fall.
# The 1.3.5 rule confirmed it at 10642.2 s, 51.9 minutes after the first 0.2 C fall at 7529.9 s.
RECORDED_FALL_OFF = 24.61
RECORDED_FALL = (
    (692.7, 24.85), (2007.6, 25.28), (2349.1, 25.31), (2941.9, 25.42), (2952.1, 25.38), (3644.8, 25.46), (5411.3, 25.49), (6425.7, 25.38),
    (7529.9, 25.28), (8523.7, 25.26), (8825.5, 25.24), (10642.2, 25.17), (11766.5, 25.21),
)
# 2026-12-02 22:48 KST, the slow room sensor alone: maximum 24.07 at 126 min, then 0.1-0.2 C below it
# until the six-hour limit, never the 0.3 C the fall rule needs.
RECORDED_PLATEAU_OFF = 23.33
RECORDED_PLATEAU = (
    (352.3, 23.46), (1496.5, 23.78), (2048.7, 23.76), (3514.5, 23.99), (5070.2, 24), (5201.4, 23.96), (6104.8, 24.03), (7540.2, 24.07),
    (8273, 24.02), (8685.2, 23.98), (9528.4, 24), (10371.6, 23.99), (11686.5, 23.98), (13052.3, 23.96), (13845.4, 23.93), (15170.5, 23.92),
    (17560.1, 23.9), (18373.2, 23.93), (18464.3, 23.96), (18544.8, 23.88), (18765.8, 23.92), (19047, 23.95), (20191.8, 23.92), (20794.2, 23.9),
)
SIX_HOURS = 6 * 3600


class PeakTrackerTests(unittest.TestCase):
    # Validate genuine consecutive falling reports, not timers or repeated cached values; related: curve_learning.py.
    def test_jitter_and_repeated_low_values_wait_for_additional_drop(self):
        tracker = PeakTracker(0, 0, 26.6, 26.0, True)
        for at, temperature in ((1,26.5),(2,26.4),(3,26.4),(4,26.4)):
            self.assertFalse(tracker.report(temperature, at * STEP))
        self.assertTrue(tracker.report(26.3, 5 * STEP))
        self.assertEqual(tracker.peak_temperature, 26.6)
        self.assertEqual(tracker.peak_at, 0)
        self.assertAlmostEqual(tracker.confirmation_extra_drop, .1)
        self.assertEqual(tracker.confirmation_persist_seconds, 3 * STEP)

    def test_duplicate_and_out_of_order_reports_cannot_confirm(self):
        tracker = PeakTracker(0, 0, 26.6, 26.0, True)
        self.assertFalse(tracker.report(26.3, 10 * STEP))
        self.assertFalse(tracker.report(26.2, 10 * STEP))
        self.assertFalse(tracker.report(26.2, 9 * STEP))
        self.assertTrue(tracker.report(26.2, 11 * STEP))

    def test_rebound_above_threshold_and_new_peak_reset_confirmation(self):
        tracker = PeakTracker(0, 0, 26.6, 26.0, True)
        for at, temperature in ((1,26.4),(2,26.5),(3,26.4),(4,26.7),(5,26.5)):
            self.assertFalse(tracker.report(temperature, at * STEP))
        self.assertTrue(tracker.report(26.4, 6 * STEP))
        self.assertEqual(tracker.peak_at, 4 * STEP)
        self.assertEqual(tracker.peak_temperature, 26.7)

    def test_small_falls_accumulate_from_first_qualifying_decline(self):
        # Averaged rooms fall in small steps; the extra 0.1 C is measured from the first
        # qualifying report, so 26.3 -> 26.25 -> 26.2 confirms on the third report.
        tracker = PeakTracker(0, 0, 26.6, 26.0, True)
        self.assertFalse(tracker.report(26.3, 1 * STEP))
        self.assertFalse(tracker.report(26.25, 2 * STEP))
        self.assertTrue(tracker.report(26.2, 3 * STEP))
        self.assertAlmostEqual(tracker.confirmation_extra_drop, .1)
        self.assertEqual(tracker.peak_at, 0)

    def test_slow_averaged_decline_confirms_peak(self):
        # 2026-11-21 night cycle: two-sensor mean peaked at 25.3075 and fell by 0.025 C steps.
        tracker = PeakTracker(0, 0, 25.3075, 24.5, True)
        temperatures = [25.28, 25.25, 25.2, 25.175, 25.15, 25.1, 25.125, 25.1, 25.075,
                        25.05, 25.025, 25.0]
        results = [tracker.report(value, at * STEP) for at, value in enumerate(temperatures, start=1)]
        self.assertTrue(any(results))
        self.assertEqual(results.index(True), temperatures.index(25.0))
        self.assertAlmostEqual(tracker.peak_temperature, 25.3075)

    def test_decline_anchor_does_not_creep_down_with_each_report(self):
        tracker = PeakTracker(0, 0, 26.6, 26.0, True)
        for at, value in ((1, 26.4), (2, 26.35), (3, 26.33), (4, 26.31)):
            self.assertFalse(tracker.report(value, at * STEP))
        self.assertTrue(tracker.report(26.3, 5 * STEP))

    def test_single_noisy_low_report_cannot_confirm_alone(self):
        tracker = PeakTracker(0, 0, 26.6, 26.0, True)
        self.assertFalse(tracker.report(26.2, 1 * STEP))
        self.assertFalse(tracker.report(26.5, 2 * STEP))
        self.assertFalse(tracker.report(26.4, 3 * STEP))
        self.assertFalse(tracker.report(26.35, 4 * STEP))
        self.assertTrue(tracker.report(26.3, 5 * STEP))

    def test_invalid_report_and_unobserved_response_cannot_confirm(self):
        tracker = PeakTracker(0, 0, 26.6, 26.6, False)
        self.assertFalse(tracker.report(26.3, 60 * STEP))
        self.assertFalse(tracker.report(26.2, 120 * STEP))
        tracker.responded = True
        self.assertFalse(tracker.report(26.3, 180 * STEP))
        self.assertFalse(tracker.report(float("nan"), 181 * STEP))
        self.assertFalse(tracker.report(26.2, 182 * STEP))
        self.assertTrue(tracker.report(26.1, 183 * STEP))

    # The decline must be held; related: history.py PEAK_CONFIRM_PERSIST_SECONDS.
    def test_fall_that_is_not_held_long_enough_waits_for_a_later_report(self):
        tracker = PeakTracker(0, 0, 26.6, 26.0, True)
        self.assertFalse(tracker.report(26.4, 60))
        # 0.1 C more after 14 minutes: both thresholds are met, the hold time is not.
        self.assertFalse(tracker.report(26.3, 60 + PEAK_CONFIRM_PERSIST_SECONDS - 60))
        self.assertIsNone(tracker.confirmation_persist_seconds)
        self.assertEqual(tracker.decline_at, 60)
        # A repeated value after the hold time confirms: the decline lasted, nothing new is needed.
        self.assertTrue(tracker.report(26.3, 60 + PEAK_CONFIRM_PERSIST_SECONDS))
        self.assertEqual(tracker.confirmation_persist_seconds, PEAK_CONFIRM_PERSIST_SECONDS)
        self.assertEqual((tracker.peak_at, tracker.peak_temperature), (0, 26.6))

    def test_return_into_the_band_restarts_the_hold_time(self):
        tracker = PeakTracker(0, 0, 26.6, 26.0, True)
        self.assertFalse(tracker.report(26.3, 60))
        self.assertFalse(tracker.report(26.2, 600))
        # One report within 0.2 C of the maximum ends the decline; the next fall starts a new one.
        self.assertFalse(tracker.report(26.45, 840))
        self.assertIsNone(tracker.decline_at)
        self.assertFalse(tracker.report(26.3, 900))
        self.assertFalse(tracker.report(26.2, 1200))
        self.assertFalse(tracker.report(26.2, 900 + PEAK_CONFIRM_PERSIST_SECONDS - 1))
        self.assertTrue(tracker.report(26.2, 900 + PEAK_CONFIRM_PERSIST_SECONDS))
        self.assertEqual(tracker.peak_at, 0)

    def test_three_minute_swings_of_03_c_never_confirm_while_the_level_rises(self):
        # 0.35 C peak-to-peak every three minutes on a level that rises 0.3 C per hour. Each swing
        # passes 0.225 C and then 0.35 C below the maximum 30 s apart: both thresholds, no hold.
        tracker = PeakTracker(0, 0, 24.0, 23.5, True)
        pattern = (0.175, 0.0, -0.05, -0.175, 0.0, 0.1)
        for step in range(6, 6 * 120):
            at = step * 30
            self.assertFalse(tracker.report(round(24.0 + at / 3600 * 0.3 + pattern[step % 6], 3), at))
        self.assertGreater(tracker.peak_temperature, 25.7)
        # The maximum is the top of the last swing, not an early one frozen by a confirmation.
        self.assertEqual(tracker.peak_at, 6 * 119 * 30)

    def test_recorded_boiler_sensor_swings_after_off_do_not_confirm(self):
        tracker = PeakTracker(0, 0, RECORDED_JITTER_OFF, RECORDED_JITTER_OFF - 0.7, True)
        confirmed = [at for at, value in RECORDED_JITTER if tracker.report(value, at)]
        self.assertEqual(confirmed, [])
        # The maximum keeps following the reference instead of freezing at 23.91 after 3.8 minutes.
        self.assertEqual((tracker.peak_at, tracker.peak_temperature), (544.9, 24))

    def test_recorded_slow_fall_confirms_at_the_same_report_as_before(self):
        tracker = PeakTracker(0, 0, RECORDED_FALL_OFF, RECORDED_FALL_OFF - 1.0, True)
        confirmed = [at for at, value in RECORDED_FALL if tracker.report(value, at)]
        self.assertEqual(confirmed[0], 10642.2)
        self.assertEqual((tracker.peak_at, tracker.peak_temperature), (5411.3, 25.49))
        self.assertAlmostEqual(tracker.confirmation_persist_seconds, 10642.2 - 7529.9)


class PlateauEvidenceTests(unittest.TestCase):
    """Accepting a maximum at the observation limit; related: history.py plateau_evidence."""

    @staticmethod
    def reports(*points, off=24.0):
        return [(0, off), *points]

    def test_held_mean_weights_each_value_by_its_duration(self):
        reports = [(0, 20.0), (600, 21.0), (900, 23.0)]
        self.assertAlmostEqual(held_mean(reports, 0, 1200), (600 * 20 + 300 * 21 + 300 * 23) / 1200)
        self.assertAlmostEqual(held_mean(reports, 300, 900), (300 * 20 + 300 * 21) / 600)
        self.assertEqual(held_mean(reports, 1000, 5000), 23.0)
        self.assertIsNone(held_mean(reports, -1, 600))
        self.assertIsNone(held_mean(reports, 600, 600))
        self.assertIsNone(held_mean([], 0, 600))

    def test_old_maximum_with_a_flat_tail_is_accepted(self):
        reports = self.reports((3600, 24.6), (7200, 24.8), (9000, 24.7), (16000, 24.68))
        evidence = plateau_evidence(reports, 0, SIX_HOURS, 7200, 24.8, True)
        self.assertTrue(evidence["accepted"])
        self.assertIsNone(evidence["reason"])
        self.assertEqual(evidence["peak_age_minutes"], 240)
        self.assertAlmostEqual(evidence["final_mean"], 24.68)
        self.assertAlmostEqual(evidence["rise_c"], 24.68 - (1600 * 24.7 + 2000 * 24.68) / 3600)
        self.assertEqual(evidence["minimum_peak_age_minutes"], PLATEAU_MIN_AGE_SECONDS / 60)
        self.assertEqual(evidence["maximum_rise_c"], PLATEAU_MAX_RISE)

    def test_maximum_inside_the_final_hour_is_still_rising(self):
        reports = self.reports((3600, 24.3), (10800, 24.6), (18000, 24.8), (SIX_HOURS - 1800, 24.9))
        evidence = plateau_evidence(reports, 0, SIX_HOURS, SIX_HOURS - 1800, 24.9, True)
        self.assertFalse(evidence["accepted"])
        self.assertEqual(evidence["reason"], "PEAK_TOO_RECENT")
        self.assertEqual(evidence["peak_age_minutes"], 30)

    def test_reference_that_climbs_again_below_an_old_maximum_is_rejected(self):
        # Maximum at one hour, a fall, then a climb of 0.2 C from the fifth to the sixth hour.
        reports = self.reports((3600, 25.0), (7200, 24.5), (14400, 24.5), (18000, 24.7))
        evidence = plateau_evidence(reports, 0, SIX_HOURS, 3600, 25.0, True)
        self.assertFalse(evidence["accepted"])
        self.assertEqual(evidence["reason"], "STILL_RISING")
        self.assertAlmostEqual(evidence["rise_c"], 0.2)
        # The same shape with a climb inside the tolerance is a plateau.
        level = self.reports((3600, 25.0), (7200, 24.5), (14400, 24.5), (18000, 24.5 + PLATEAU_MAX_RISE))
        self.assertTrue(plateau_evidence(level, 0, SIX_HOURS, 3600, 25.0, True)["accepted"])

    def test_no_heating_response_short_observation_and_missing_data_are_rejected(self):
        reports = self.reports((3600, 23.9), (7200, 23.8))
        self.assertEqual(plateau_evidence(reports, 0, SIX_HOURS, 0, 24.0, False)["reason"], "NO_HEATING_RESPONSE")
        self.assertTrue(plateau_evidence(reports, 0, SIX_HOURS, 0, 24.0, True)["accepted"])
        short = 2 * PLATEAU_MIN_AGE_SECONDS - 1
        self.assertEqual(plateau_evidence(reports, 0, short, 0, 24.0, True)["reason"], "OBSERVATION_TOO_SHORT")
        self.assertEqual(plateau_evidence(reports, 0, SIX_HOURS, None, None, True)["reason"], "NO_PEAK_CANDIDATE")
        self.assertEqual(plateau_evidence([], 0, SIX_HOURS, 0, 24.0, True)["reason"], "INSUFFICIENT_REPORTS")
        late = [(SIX_HOURS - 600, 23.9)]
        self.assertEqual(plateau_evidence(late, 0, SIX_HOURS, 0, 24.0, True)["reason"], "INSUFFICIENT_REPORTS")

    def test_reports_after_the_limit_are_not_evidence(self):
        reports = self.reports((3600, 24.8), (7200, 24.7), (SIX_HOURS + 60, 26.0))
        evidence = plateau_evidence(reports, 0, SIX_HOURS, 3600, 24.8, True)
        self.assertTrue(evidence["accepted"])
        self.assertAlmostEqual(evidence["final_mean"], 24.7)

    def test_recorded_plateau_is_accepted_with_its_observed_maximum(self):
        tracker = PeakTracker(0, 0, RECORDED_PLATEAU_OFF, RECORDED_PLATEAU_OFF - 0.3, True)
        self.assertFalse(any(tracker.report(value, at) for at, value in RECORDED_PLATEAU))
        self.assertEqual((tracker.peak_at, tracker.peak_temperature), (7540.2, 24.07))
        evidence = plateau_evidence([(0, RECORDED_PLATEAU_OFF), *RECORDED_PLATEAU], 0, SIX_HOURS,
                                    tracker.peak_at, tracker.peak_temperature, tracker.responded)
        self.assertTrue(evidence["accepted"])
        self.assertAlmostEqual(evidence["peak_age_minutes"], (SIX_HOURS - 7540.2) / 60)
        self.assertLess(evidence["final_mean"], 24.07)
        self.assertLess(abs(evidence["rise_c"]), 0.01)

    def test_recorded_jitter_reference_is_not_a_plateau_after_two_hours_of_rise(self):
        # A reference whose maximum is 20 minutes old at the limit stays incomplete.
        reports = [(0, 23.0), (3600, 23.6), (7200, 23.9), (12000, 24.1), (SIX_HOURS - 1200, 24.27), (SIX_HOURS - 600, 24.1)]
        evidence = plateau_evidence(reports, 0, SIX_HOURS, SIX_HOURS - 1200, 24.27, True)
        self.assertEqual(evidence["reason"], "PEAK_TOO_RECENT")


class ThermalObservationTests(unittest.TestCase):
    def test_immediate_cooling_after_observed_on_response_is_a_valid_zero_coast(self):
        observation = ThermalObservation()
        observation.seed_heater(False)
        observation.observe_heater(True, 0, 24)
        for minute, temperature in ((10, 24.1), (20, 24.2), (30, 24.3)):
            observation.report_temperature(temperature, minute * 60)
        observation.observe_heater(False, 1800, 24.3)
        observation.report_temperature(24.0, 2400)
        observation.report_temperature(23.9, 3000)
        self.assertEqual(observation.completed_cycles, 0)
        observation.report_temperature(23.9, 2400 + PEAK_CONFIRM_PERSIST_SECONDS)
        self.assertEqual(observation.completed_cycles, 1)
        self.assertEqual(observation.last_cycle.residual_rise, 0)
        self.assertEqual(observation.last_cycle.peak_delay_minutes, 0)

    # A short pulse can respond only after OFF; related: thermal_model.py, curve_learning.py.
    def test_thirty_minute_pulse_tracks_delayed_rise_and_ignores_single_reversal(self):
        observation = ThermalObservation()
        observation.seed_heater(False)
        for minute, temperature in ((-20, 24.1), (-10, 24.05), (0, 24)):
            observation.report_temperature(temperature, minute * 60)
        observation.observe_heater(True, 0, 24)
        for minute in (10, 20, 30):
            observation.report_temperature(24, minute * 60)
        observation.observe_heater(False, 1800, 24)
        for minute, temperature in ((40, 23.9), (50, 23.9), (60, 24), (70, 24.2),
                                    (80, 24.4), (90, 24.6), (100, 24.7), (110, 24.7),
                                    (120, 24.6), (130, 24.7), (140, 24.7), (150, 24.6)):
            observation.report_temperature(temperature, minute * 60)
            self.assertEqual(observation.completed_cycles, 0)
        observation.report_temperature(24.4, 160 * 60)
        self.assertEqual(observation.completed_cycles, 0)
        observation.report_temperature(24.3, 175 * 60)
        result = observation.last_cycle
        self.assertEqual(result.peak_method, "fall")
        self.assertEqual(result.response_delay_minutes, 60)
        self.assertAlmostEqual(result.residual_rise, 0.7)
        self.assertEqual(result.peak_delay_minutes, 110)
        self.assertEqual(result.off_context["start_temperature"], 24)
        self.assertEqual(result.off_context["on_delta"], 0)
        self.assertLess(result.off_context["pre_slope"], 0)
        self.assertLess(result.coast_curve[1][1], 0)

    def test_no_response_timeout_does_not_learn_initial_cooling_as_peak(self):
        observation = ThermalObservation()
        observation.seed_heater(False)
        observation.observe_heater(True, 0, 24)
        for minute in (10, 20, 30):
            observation.report_temperature(24, minute * 60)
        observation.observe_heater(False, 1800, 24)
        for minute in range(40, 401, 10):
            observation.report_temperature(24 - (minute - 30) * 0.002, minute * 60)
        self.assertEqual(observation.completed_cycles, 0)
        self.assertIsNone(observation.off_at)

    # Predictive slopes use held grids without changing actual reports; related: history.py, runtime.py.
    def test_predictive_slope_flattens_without_new_reports(self):
        observation = ThermalObservation()
        for timestamp in range(0, 2701, 300):
            observation.report_temperature(20 + timestamp / 3600, timestamp)
        self.assertAlmostEqual(observation.temperature_slope, 1)
        before = observation.history.samples
        observation.advance_time(5400)
        self.assertEqual(observation.temperature_slope, 0)
        self.assertEqual(observation.history.samples, before)
        self.assertEqual(observation.completed_cycles, 0)

    def test_predictive_slope_ignores_evidence_outside_45_minutes(self):
        observation = ThermalObservation()
        observation.report_temperature(35, 0)
        for timestamp in (900, 1800, 2700, 3600, 4500):
            observation.report_temperature(20 - timestamp / 3600 * 0.2, timestamp)
        # Hand-calculated regression of held grid values: 19.9 x3, 19.85 x3, 19.8 x3, 19.75.
        self.assertAlmostEqual(observation.temperature_slope, -0.19636363636)

    def test_report_cadence_does_not_switch_predictive_regression_modes(self):
        observation = ThermalObservation()
        for timestamp in (0, 300, 600, 900, 1200, 1500):
            observation.report_temperature(20 + timestamp / 3600, timestamp)
        self.assertAlmostEqual(observation.temperature_slope, 1)
        observation.advance_time(1800)
        before_late_report = observation.temperature_slope
        observation.report_temperature(20.5, 1801)
        self.assertGreater(observation.temperature_slope, before_late_report)
        self.assertLessEqual(observation.temperature_slope, 1.01)
        observation.advance_time(2100)
        self.assertIsNotNone(observation.temperature_slope)
        self.assertEqual(len(observation.history.samples), 7)

    def test_predictive_grid_is_independent_of_wall_or_monotonic_epoch(self):
        first, shifted = ThermalObservation(), ThermalObservation()
        offset = 1790000123.25
        for timestamp, temperature in ((0, 20), (610, 20.1), (1500, 20.2)):
            first.report_temperature(temperature, timestamp)
            shifted.report_temperature(temperature, timestamp + offset)
        first.advance_time(2400)
        shifted.advance_time(2400 + offset)
        self.assertAlmostEqual(first.temperature_slope, shifted.temperature_slope)

    def test_held_grid_needs_ten_minutes_and_resets_on_invalid_input(self):
        observation = ThermalObservation()
        observation.report_temperature(20, 0)
        observation.advance_time(599)
        self.assertIsNone(observation.temperature_slope)
        observation.advance_time(600)
        self.assertEqual(observation.temperature_slope, 0)
        observation.report_temperature(None, 2500)
        observation.report_temperature(20, 3600)
        self.assertIsNone(observation.temperature_slope)
        observation.advance_time(4200)
        self.assertEqual(observation.temperature_slope, 0)

    def test_display_slope_holds_last_value_but_learning_slope_stays_unavailable(self):
        observation = ThermalObservation()
        for timestamp in (0, 600, 1200):
            observation.report_temperature(20 + timestamp / 3600, timestamp)
        self.assertAlmostEqual(observation.display_temperature_slope, 1)
        observation.history.clear()
        observation.report_temperature(20.4, 1200.1)
        self.assertIsNone(observation.temperature_slope)
        self.assertAlmostEqual(observation.display_temperature_slope, 1)
        observation.report_temperature(None, 1202)
        self.assertIsNone(observation.temperature_slope)
        self.assertAlmostEqual(observation.display_temperature_slope, 1)

    def test_heating_response_and_post_off_peak_are_observed(self):
        observation = ThermalObservation()
        observation.seed_heater(False)
        observation.report_temperature(20.0, 0)
        observation.observe_heater(True, 0, 20.0)
        for timestamp, temperature in ((600, 20.05), (1200, 20.2), (1800, 20.4)):
            observation.report_temperature(temperature, timestamp)
        observation.observe_heater(False, 1800, 20.4)
        for timestamp, temperature in (
            (2400, 20.8), (3000, 21.0), (3600, 20.95), (4200, 20.8),
            (4800, 20.6), (5400, 20.4),
        ):
            observation.report_temperature(temperature, timestamp)
        self.assertEqual(observation.completed_cycles, 1)
        self.assertAlmostEqual(observation.last_cycle.response_delay_minutes, 20)
        self.assertIsNotNone(observation.last_cycle.heating_rate_c_per_hour)
        self.assertAlmostEqual(observation.last_cycle.residual_rise, 0.6)
        self.assertAlmostEqual(observation.last_cycle.peak_delay_minutes, 20)
        self.assertEqual(observation.last_cycle.heating_duration_minutes, 30)
        self.assertEqual(observation.last_cycle.response_curve[0], (0.0, 0.0))
        self.assertAlmostEqual(observation.last_cycle.response_curve[-1][1], 0.4)
        self.assertEqual(observation.last_cycle.coast_curve[0], (0.0, 0.0))
        self.assertEqual(observation.last_cycle.coast_curve[-1], (20.0, 1.0))

    def test_curvature_uses_disjoint_windows_and_resets_on_sensor_loss(self):
        observation = ThermalObservation()
        observation.seed_heater(False)
        observation.observe_heater(True, 0, 20)
        for minute in range(10, 100, 10):
            rise = (minute / 60) ** 2 * 0.4
            observation.report_temperature(20 + rise, minute * 60)
        self.assertGreater(observation.temperature_curvature, 0)
        self.assertIsNotNone(observation.heating_profile(90 * 60, 15 * 60))
        observation.report_temperature(None, 91 * 60)
        self.assertIsNone(observation.temperature_curvature)
        self.assertIsNone(observation.heating_profile(91 * 60, 15 * 60))

    def test_peak_is_last_plateau_report_and_requires_real_decline(self):
        observation = ThermalObservation()
        observation.seed_heater(False)
        observation.observe_heater(True, 0, 20)
        for timestamp, temperature in ((600, 20.1), (1200, 20.2), (1800, 20.3)):
            observation.report_temperature(temperature, timestamp)
        observation.observe_heater(False, 1800, 20.3)
        observation.report_temperature(20.6, 2100)
        observation.report_temperature(20.6, 2700)
        observation.report_temperature(20.6, 3300)
        self.assertEqual(observation.completed_cycles, 0)
        observation.report_temperature(20.3, 3600)
        self.assertEqual(observation.completed_cycles, 0)
        observation.report_temperature(20.2, 4500)
        self.assertEqual(observation.completed_cycles, 1)
        self.assertEqual(observation.last_cycle.peak_temperature, 20.6)
        self.assertEqual(observation.last_cycle.peak_delay_minutes, 25)

    # Held valid state preserves ON/coast continuity without fabricating reports; related: history.py.
    def test_report_gap_preserves_cycle_and_profile_without_extra_samples(self):
        observation = ThermalObservation(max_report_gap=900)
        observation.seed_heater(False)
        observation.observe_heater(True, 0, 20)
        observation.report_temperature(20.1, 600)
        before = observation.history.samples
        profile = observation.heating_profile(1799, 900)
        self.assertEqual(profile[0], 1799 / 60)
        self.assertAlmostEqual(profile[1], .1)
        self.assertEqual(observation.history.samples, before)
        observation.report_temperature(20.3, 1800)
        self.assertEqual(observation.heating_started, 0)
        observation.observe_heater(False, 2400, 20.4)
        self.assertEqual(observation.off_at, 2400)
        observation.report_temperature(20.7, 4800)
        self.assertEqual(observation.completed_cycles, 0)
        observation.report_temperature(20.4, 7200)
        self.assertEqual(observation.completed_cycles, 0)
        observation.report_temperature(20.3, 9600)
        self.assertEqual(observation.completed_cycles, 1)
        self.assertAlmostEqual(observation.last_cycle.residual_rise, .3)

    def test_long_report_gap_keeps_peak_timeout_and_invalid_state_gates(self):
        observation = ThermalObservation(max_report_gap=900, max_peak_wait_seconds=3600)
        observation.seed_heater(False)
        observation.observe_heater(True, 0, 20)
        observation.report_temperature(20.3, 1200)
        observation.observe_heater(False, 1800, 20.3)
        observation.report_temperature(20.6, 5401)
        self.assertIsNone(observation.off_at)
        self.assertEqual(observation.completed_cycles, 0)
        observation.observe_heater(True, 6000, 20.6)
        observation.report_temperature(None, 8000)
        self.assertIsNone(observation.heating_profile(9000, 900))
        observation.report_temperature(20.6, 9500)
        self.assertIsNone(observation.heating_started)

    def test_startup_mid_cycle_and_sensor_loss_do_not_complete_partial_cycle(self):
        observation = ThermalObservation()
        observation.seed_heater(True)
        observation.observe_heater(False, 100, 20)
        self.assertIsNone(observation.off_at)
        observation.report_temperature(20, 200)
        observation.report_temperature(None, 300)
        self.assertEqual(observation.history.samples, ())
        self.assertEqual(observation.completed_cycles, 0)

    def test_manual_switch_transition_invalidates_partial_cycle(self):
        observation = ThermalObservation()
        observation.seed_heater(False)
        observation.report_temperature(20, 0)
        observation.observe_heater(True, 0, 20)
        observation.report_temperature(20.2, 1200)
        observation.invalidate_cycle(False)
        self.assertIsNone(observation.heating_started)
        self.assertIsNone(observation.off_at)
        self.assertEqual(observation.completed_cycles, 0)


class ThermalObservationPlateauTests(unittest.TestCase):
    """The observation limit with and without a finished rise; related: history.py, thermal_model.py."""

    @staticmethod
    def heated(off_value):
        observation = ThermalObservation()
        observation.seed_heater(False)
        observation.observe_heater(True, 0, off_value - 0.6)
        for minute in (10, 20, 30, 40):
            observation.report_temperature(off_value - 0.6 + minute * 0.015, minute * 60)
        observation.observe_heater(False, 2400, off_value)
        return observation

    def test_recorded_plateau_completes_at_the_limit_as_a_plateau_cycle(self):
        observation = self.heated(RECORDED_PLATEAU_OFF)
        for at, value in RECORDED_PLATEAU:
            observation.report_temperature(value, 2400 + at)
            self.assertEqual(observation.completed_cycles, 0)
        # The limit is noticed with the first report after it; that report is not evidence.
        observation.report_temperature(25.0, 2400 + SIX_HOURS + 30)
        self.assertEqual(observation.completed_cycles, 1)
        cycle = observation.last_cycle
        self.assertEqual(cycle.peak_method, "plateau")
        self.assertEqual(cycle.peak_temperature, 24.07)
        self.assertAlmostEqual(cycle.residual_rise, 24.07 - RECORDED_PLATEAU_OFF)
        self.assertAlmostEqual(cycle.peak_delay_minutes, 7540.2 / 60)
        self.assertEqual(cycle.coast_curve[0], (0.0, 0.0))
        self.assertAlmostEqual(cycle.coast_curve[-1][1], 1.0)
        self.assertIsNone(observation.off_at)

    def test_reference_still_rising_at_the_limit_stays_incomplete(self):
        observation = self.heated(24.0)
        for minute in range(10, 361, 10):
            observation.report_temperature(24.0 + minute * 0.003, 2400 + minute * 60)
        observation.report_temperature(25.2, 2400 + SIX_HOURS + 30)
        self.assertEqual(observation.completed_cycles, 0)
        self.assertIsNone(observation.last_cycle)
        self.assertIsNone(observation.off_at)

    def test_next_heating_before_the_limit_never_makes_a_plateau_cycle(self):
        observation = self.heated(RECORDED_PLATEAU_OFF)
        for at, value in RECORDED_PLATEAU[:16]:
            observation.report_temperature(value, 2400 + at)
        observation.observe_heater(True, 2400 + 15300, 23.92)
        observation.report_temperature(23.95, 2400 + SIX_HOURS + 30)
        self.assertEqual(observation.completed_cycles, 0)


if __name__ == "__main__":
    unittest.main()
