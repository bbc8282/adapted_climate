"""Verify five-minute curve contracts; related: curve_learning.py and curve_storage.py."""

import unittest

from custom_components.adaptive_floor_heating.curve_learning import (
    CurveResult, CurveStandards, CurveTracker,
)
from custom_components.adaptive_floor_heating.off_response import valid_profile

# Recorded 2026-12-02 22:48 KST, one slow bedroom sensor, as (seconds after OFF, temperature):
# maximum 24.07 at 126 min, then 0.1-0.2 C below it until the six-hour limit. OFF at 23.33.
# The same series is used in test_history.py.
RECORDED_PLATEAU_OFF = 23.33
RECORDED_PLATEAU = (
    (352.3, 23.46), (1496.5, 23.78), (2048.7, 23.76), (3514.5, 23.99), (5070.2, 24), (5201.4, 23.96), (6104.8, 24.03), (7540.2, 24.07),
    (8273, 24.02), (8685.2, 23.98), (9528.4, 24), (10371.6, 23.99), (11686.5, 23.98), (13052.3, 23.96), (13845.4, 23.93), (15170.5, 23.92),
    (17560.1, 23.9), (18373.2, 23.93), (18464.3, 23.96), (18544.8, 23.88), (18765.8, 23.92), (19047, 23.95), (20191.8, 23.92), (20794.2, 23.9),
)
SIX_HOURS = 6 * 3600
OFF_AT = 1800


def heated_tracker(off_value):
    """Thirty minutes of heating that ends at ``off_value`` with a measured response."""
    tracker = CurveTracker()
    tracker.seed(False, off_value - 0.3, 0)
    tracker.switch(True, 0, start_reason="THRESHOLD_START")
    for minute in (10, 20, 30):
        tracker.report_temperature(round(off_value - 0.3 + minute * 0.01, 3), minute * 60)
    tracker.switch(False, OFF_AT, off_reason="TARGET_REACHED", response_observed=True,
                   target_peak_temperature=off_value)
    return tracker


class CurveLearningTests(unittest.TestCase):
    # New OFF evidence shares the predictive held-state slope; related: history.py, runtime.py.
    def test_off_slope_flattens_without_inventing_peak_reports(self):
        tracker = CurveTracker()
        tracker.report_temperature(20, 0)
        tracker.switch(False, 0)
        tracker.switch(True, 0)
        for timestamp in range(300, 1801, 300):
            tracker.report_temperature(20 + timestamp / 3600, timestamp)
        samples = tracker.cycle.on_history.samples
        tracker.switch(False, 4800)
        self.assertEqual(tracker.cycle.slope_at_off, 0)
        self.assertEqual(tracker.cycle.on_history.samples, samples)
        self.assertIsNone(tracker.cycle.peak_at)
        self.assertEqual(len(tracker.cycle.off_reports), 1)

    def test_runtime_peak_curve_generalizes_start_and_target_temperatures(self):
        model = CurveStandards()
        samples = [
            (20, 0.8), (40, 1.6), (60, 2.4),
        ]
        model.load_runtime_samples(samples)
        self.assertAlmostEqual(model.required_heating_minutes(18, 20), 50)
        self.assertAlmostEqual(model.required_heating_minutes(21, 23), 50)
        self.assertAlmostEqual(model.predicted_peak(18, 50), 20)

    def test_runtime_peak_curve_uses_outdoor_band_after_three_samples(self):
        model = CurveStandards()
        # (heater minutes, peak rise, lag, outdoor temperature, completed_at)
        model.load_runtime_samples([
            (20, 0.5, 0, -7, 1), (40, 1.0, 0, -7, 2), (60, 1.5, 0, -7, 3),
            (20, 1.0, 0, 5, 4), (40, 2.0, 0, 5, 5), (60, 3.0, 0, 5, 6),
        ])
        self.assertAlmostEqual(model.predicted_peak(18, 40, -6), 19.0)
        self.assertAlmostEqual(model.predicted_peak(18, 40, 5), 20.0)

    def test_runtime_peak_curve_waits_for_three_complete_heating_cycles(self):
        model = CurveStandards()
        model.load_runtime_samples([(20, 0.8), (40, 1.6)])
        self.assertIsNone(model.required_heating_minutes(18, 20))
        model.load_runtime_samples([(20, 0.8), (40, 1.6), (60, 2.4)])
        self.assertEqual(model.required_heating_minutes(18, 20), 50)

    def test_runtime_peak_curve_accounts_for_heating_response_lag(self):
        model = CurveStandards()
        model.load_runtime_samples([(80, 2.0, 40), (100, 2.5, 50), (120, 3.0, 60)])
        self.assertAlmostEqual(model.required_heating_minutes(20, 21), 65)

    # Similar durations share evidence, and a weak short cycle cannot set the control floor.
    def test_runtime_outcome_weights_pool_conflicting_observations(self):
        model = CurveStandards()
        model.load_runtime_samples([
            (24, 1.5, 0, 7, None, .2), (26, .5, 0, 7, None, 1),
            (36, .6, 0, 7, None, 1), (50, 2, 0, 7, None, 1),
        ])
        self.assertAlmostEqual(model.predicted_peak(22, 30, 7), 22 + 1.4 / 2.2)
        self.assertEqual(model.runtime_control_minimum(7), 36)

    # Reproduce the field-like long plateau beyond the old three-hour boundary; related: history.py.
    def test_long_plateau_02_then_01_drop_confirms_both_models_before_six_hours(self):
        from custom_components.adaptive_floor_heating.history import ThermalObservation
        curve, basic = CurveTracker(), ThermalObservation()
        curve.seed(False, 23.4, 0)
        basic.seed_heater(False)
        curve.switch(True, 0)
        basic.observe_heater(True, 0, 23.4)
        on_anchors = [(0,23.4),(10,23.2),(30,23.3),(60,23.8),(90,24.6),(120,25.6),(140,26.1)]
        for minute in range(10,141,10):
            temperature = next(value for at,value in reversed(on_anchors) if at <= minute)
            curve.report_temperature(temperature, minute*60)
            basic.report_temperature(temperature, minute*60)
        curve.switch(False, 140*60)
        basic.observe_heater(False, 140*60, 26.1)
        anchors = [(0,26.1),(10,26.3),(25,26.4),(50,26.5),(91,26.6),
                   (159,26.5),(161,26.6),(165,26.5),(168,26.6),(172,26.5),
                   (175,26.6),(178,26.5),(191,26.4),(201,26.3),(211,26.2)]
        # The first 0.2 C fall is at +191 min and the extra 0.1 C at +201 min; the decline has
        # been held for the required 15 minutes at +206 min.
        for elapsed in range(1, 207):
            temperature = next(value for minute,value in reversed(anchors) if minute <= elapsed)
            at = (140+elapsed)*60
            curve.report_temperature(temperature, at)
            basic.report_temperature(temperature, at)
            if elapsed < 206:
                self.assertEqual(curve.take_results(), [])
                self.assertEqual(basic.completed_cycles, 0)
        result = curve.take_results()[0]
        self.assertEqual(result.end_reason, "PEAK_CONFIRMED")
        self.assertEqual(result.peak_method, "fall")
        self.assertEqual(result.ended_at, (140+206)*60)
        self.assertEqual(result.peak_at, (140+177)*60)
        self.assertAlmostEqual(result.peak_confirmation_drop, .3)
        self.assertAlmostEqual(result.peak_confirmation_extra_drop, .1)
        self.assertEqual(result.peak_confirmation_reports, 2)
        self.assertEqual(result.peak_confirmation_persist_minutes, 15)
        self.assertEqual(basic.completed_cycles, 1)
        self.assertEqual(basic.last_cycle.peak_delay_minutes, 177)
        self.assertEqual(CurveStandards().assess(result), (True, "ACCEPTED"))

    def test_slow_peak_keeps_buckets_after_six_hours_on_to_peak(self):
        tracker = CurveTracker()
        tracker.seed(False, 20, 0)
        tracker.switch(True, 0)
        tracker.report_temperature(21, 3*3600)
        tracker.switch(False, 4*3600, response_observed=True)
        tracker.report_temperature(21.5, 7*3600)
        tracker.report_temperature(21.2, 7*3600+300)
        tracker.report_temperature(21.1, 7*3600+1200)
        result = tracker.take_results()[0]
        self.assertEqual(len(result.buckets), 84)
        self.assertTrue(CurveStandards().assess(result)[0])
        self.assertEqual(max(result.buckets), 83)
        self.assertEqual(result.peak_temperature, 21.5)

    # Preserve real delay and dips in a completed short pulse; related: history.py, off_response.py.
    def test_short_pulse_keeps_initial_dip_until_sustained_post_peak_decline(self):
        tracker = CurveTracker()
        tracker.seed(False, 24, 0)
        tracker.switch(True, 0)
        for minute in (10, 20, 30):
            tracker.report_temperature(24, minute * 60)
        context = {"start_temperature": 24, "on_delta": 0, "pre_slope": -0.1, "off_minutes": 240}
        tracker.switch(False, 1800, off_context=context, off_slope=0)
        for minute, temperature in ((40, 23.9), (50, 23.9), (60, 24), (70, 24.2),
                                    (80, 24.4), (90, 24.6), (100, 24.7), (110, 24.7),
                                    (120, 24.6), (130, 24.7), (140, 24.7), (150, 24.6)):
            tracker.report_temperature(temperature, minute * 60)
            self.assertEqual(tracker.take_results(), [])
        tracker.report_temperature(24.4, 160 * 60)
        self.assertEqual(tracker.take_results(), [])
        tracker.report_temperature(24.3, 175 * 60)
        result = tracker.take_results()[0]
        self.assertEqual(result.peak_at, 140 * 60)
        self.assertAlmostEqual(result.residual_rise, 0.7)
        self.assertEqual(result.start_temperature, 24)
        self.assertEqual(result.off_temperature, 24)
        self.assertAlmostEqual(result.peak_temperature, 24.7)
        self.assertEqual(result.slope_at_off, 0)
        self.assertEqual(result.off_profile["context"], context)
        self.assertTrue(any(value < 0 for _, value in result.off_profile["points"]))
        self.assertTrue(CurveStandards().assess(result)[0])
        self.assertAlmostEqual(sum(result.buckets.values()), 0.7)
        self.assertAlmostEqual(sum(tracker.cycle.cooling_buckets.values()), -0.3)

    def test_unresponsive_pulse_times_out_without_valid_peak(self):
        tracker = CurveTracker()
        tracker.seed(False, 24, 0)
        tracker.switch(True, 0)
        tracker.switch(False, 1800)
        for minute in range(40, 210, 10):
            tracker.report_temperature(24 - minute * 0.002, minute * 60)
        tracker.advance(1800 + 21600)
        result = tracker.take_results()[0]
        self.assertEqual(result.end_reason, "PEAK_TIMEOUT")
        self.assertEqual(result.invalid_reason, "INCOMPLETE_PEAK")
        self.assertEqual(result.start_temperature, 24)
        self.assertEqual(result.off_temperature, 24)
        self.assertIsNone(result.peak_temperature)
        self.assertFalse(CurveStandards().assess(result)[0])

    def test_held_temperature_creates_real_zero_buckets(self):
        tracker = CurveTracker()
        tracker.seed(False, 20.0, 0)
        tracker.switch(True, 3600, start_reason="THRESHOLD_START")
        tracker.advance(3900)
        self.assertEqual(tracker.cycle.curve_type, "WARM_HEATING")
        self.assertEqual(tracker.cycle.start_reason, "THRESHOLD_START")
        self.assertEqual(tracker.cycle.heating_buckets[0], 0.0)
        tracker.report_temperature(20.2, 3901)
        tracker.advance(4200)
        self.assertEqual(tracker.cycle.heating_buckets[1], 0.2)

    def test_cooling_continues_past_target_and_pairs_only_valid_outdoor_intervals(self):
        tracker = CurveTracker()
        tracker.seed(False, 20.0, 0)
        tracker.switch(True, 60, start_reason="PREDICTIVE_START")
        tracker.report_temperature(20.4, 360)
        tracker.switch(False, 660, off_reason="PREDICTIVE_STOP")
        tracker.report_cooling_outdoor(660, 5.0, 1710)
        tracker.report_temperature(20.6, 960)
        tracker.report_cooling_outdoor(1110, -5.0, 1710)
        tracker.advance(1560)
        self.assertEqual(tracker.take_results(), [])
        tracker.report_temperature(20.3, 1860)
        tracker.report_temperature(20.2, 2760)
        heating = tracker.take_results()
        self.assertEqual(len(heating), 1)
        self.assertEqual(heating[0].curve_type, "PREDICTIVE_WARM_HEATING")
        self.assertAlmostEqual(heating[0].residual_rise, 0.2)
        tracker.report_temperature(20.0, 3060)
        tracker.set_preset("away", 3100)
        self.assertEqual(tracker.take_results(), [])
        tracker.switch(True, 3360)
        cooling = tracker.take_results()
        self.assertEqual(len(cooling), 1)
        self.assertEqual(cooling[0].curve_type, "COOLING")
        self.assertEqual(cooling[0].end_reason, "NEXT_ON")
        self.assertIsNone(cooling[0].invalid_reason)
        self.assertEqual(cooling[0].cooling_outdoor_groups, {0: "NORMAL", 1: "COLD"})

    # Use the saved OFF goal to bound only the saving round's cooling record; related: runtime.py.
    def test_sunrise_cooling_finishes_at_the_saved_threshold(self):
        for confirming_temperature in (20.2, 19.5):
            with self.subTest(confirming_temperature=confirming_temperature):
                tracker = CurveTracker()
                tracker.seed(False, 20.0, 0)
                tracker.switch(True, 60, start_reason="PREDICTIVE_START")
                tracker.report_temperature(20.4, 360)
                tracker.switch(False, 660, off_reason="PREDICTIVE_STOP",
                               target_peak_temperature=20.0, sunrise_saving=True)
                tracker.report_temperature(20.6, 960)
                tracker.report_temperature(20.3, 1860)
                tracker.report_temperature(confirming_temperature, 2760)
                if confirming_temperature > 19.5:
                    heating, = tracker.take_results()
                    self.assertTrue(heating.sunrise_saving)
                    self.assertEqual(heating.target_peak_temperature, 20.0)
                    tracker.report_temperature(19.6, 3000)
                    self.assertEqual(tracker.take_results(), [])
                    tracker.report_temperature(19.5, 3060)
                    cooling, = tracker.take_results()
                else:
                    heating, cooling = tracker.take_results()
                    self.assertTrue(heating.sunrise_saving)
                self.assertEqual(cooling.end_reason, "SUNRISE_COOLING_TARGET")
                self.assertTrue(cooling.sunrise_saving)
                self.assertEqual(cooling.target_peak_temperature, 20.0)
                self.assertIsNone(tracker.cycle)

    def test_unavailable_sensor_marks_segment_invalid(self):
        tracker = CurveTracker()
        tracker.seed(False, 20.0, 0)
        tracker.switch(True, 60)
        tracker.report_temperature(None, 360)
        tracker.switch(False, 660)
        tracker.close_incomplete(1260, "SENSOR_UNAVAILABLE")
        result = tracker.take_results()[0]
        self.assertEqual(result.invalid_reason, "SENSOR_UNAVAILABLE")

    def test_accepted_bucket_keeps_zeros_and_uses_eighty_twenty(self):
        model = CurveStandards()
        def result(cycle_id, value):
            return CurveResult(
                cycle_id, "WARM_HEATING", "THRESHOLD_START", "TARGET_REACHED",
                "PEAK_CONFIRMED", "BALANCED", 0, 600, 900, 1500,
                {0: 0.0, 1: value, 2: 0.0}, 0.2, None,
            )
        self.assertTrue(model.apply(result("one", 0.2))[0])
        self.assertTrue(model.apply(result("two", 0.3))[0])
        self.assertEqual(model.buckets["WARM_HEATING"][0], (0.0, 2))
        self.assertAlmostEqual(model.buckets["WARM_HEATING"][1][0], 0.22)

    def test_strong_divergence_is_not_learned(self):
        model = CurveStandards()
        model.buckets["COOLING"] = {i: (-0.1, 4) for i in range(4)}
        result = CurveResult(
            "window", "COOLING", "THRESHOLD_START", "TARGET_REACHED",
            "NEXT_ON", "BALANCED", 0, 600, 900, 2100,
            {i: -0.8 for i in range(4)}, None, None,
        )
        self.assertEqual(model.assess(result), (False, "CURVE_DEVIATION"))

    def test_predictive_estimate_falls_back_to_warm_until_three_samples(self):
        model = CurveStandards()
        model.buckets["WARM_HEATING"] = {0: (0.0, 3), 1: (0.1, 3)}
        model.residual["WARM_HEATING"] = (0.6, 3)
        model.residual["PREDICTIVE_WARM_HEATING"] = (0.9, 1)
        self.assertEqual(model.estimate("PREDICTIVE_WARM_HEATING", 1), (0.1, 3))
        self.assertAlmostEqual(model.residual_rise("PREDICTIVE_WARM_HEATING"), 0.15)

    def test_peak_excludes_later_held_buckets_from_heating_standard(self):
        tracker = CurveTracker()
        tracker.seed(False, 20.0, 0)
        tracker.switch(True, 60)
        tracker.switch(False, 660)
        tracker.report_temperature(20.2, 960)
        tracker.report_temperature(20.2, 1860)
        self.assertEqual(tracker.take_results(), [])
        tracker.report_temperature(19.9, 2160)
        tracker.report_temperature(19.8, 3060)
        result = tracker.take_results()[0]
        self.assertEqual(result.peak_at, 1860)
        self.assertTrue(all(60 + (index + 1) * 300 <= 1860 for index in result.buckets))

    def test_second_rise_above_first_rise_ends_cooling_without_timer(self):
        tracker = CurveTracker()
        tracker.seed(False, 20.0, 0)
        tracker.switch(True, 60)
        tracker.report_temperature(20.4, 360)
        tracker.switch(False, 660)
        tracker.report_temperature(20.6, 960)
        tracker.advance(1560)
        tracker.report_temperature(20.3, 1860)
        tracker.report_temperature(20.2, 2760)
        self.assertEqual(tracker.take_results()[0].end_reason, "PEAK_CONFIRMED")
        tracker.report_temperature(20.3, 3060)
        tracker.report_temperature(20.1, 3360)
        tracker.report_temperature(20.25, 3660)
        self.assertEqual(tracker.take_results(), [])
        tracker.report_temperature(20.2, 3960)
        self.assertEqual(tracker.take_results(), [])
        tracker.report_temperature(20.31, 4260)
        result = tracker.take_results()[0]
        self.assertEqual(result.end_reason, "REPEATED_RISE")
        self.assertEqual(result.ended_at, 4260)

    def test_predictive_start_is_predictive_warm_after_any_away_duration(self):
        for away_duration in (10799, 10800, 14400):
            with self.subTest(duration=away_duration):
                tracker = CurveTracker()
                tracker.seed(False, 20, 0)
                tracker.set_preset("away", 1)
                tracker.set_preset("away", 200)  # Repeated command must not reset the clock.
                tracker.set_preset("home", 1 + away_duration)
                tracker.switch(True, 2 + away_duration, start_reason="PREDICTIVE_START")
                self.assertEqual(tracker.cycle.curve_type, "PREDICTIVE_WARM_HEATING")

    def test_long_home_off_is_warm_and_away_cycles_are_excluded(self):
        tracker = CurveTracker()
        tracker.seed(False, 20, 0)
        tracker.switch(True, 14400)
        self.assertEqual(tracker.cycle.curve_type, "WARM_HEATING")
        tracker.set_preset("away", 15000)
        tracker.switch(False, 15600)
        tracker.switch(True, 16000)
        tracker.switch(False, 16600)
        tracker.report_temperature(19.9, 16900)
        tracker.close_incomplete(17500, "TEST_END")
        result = tracker.take_results()[-1]
        self.assertEqual(result.preset, "away")
        self.assertFalse(CurveStandards().assess(result)[0])

    def test_cooling_prediction_requires_continuous_bucket_coverage(self):
        model = CurveStandards()
        model.buckets["COOLING"] = {0: (-0.1, 3), 1: (-0.2, 3)}
        self.assertAlmostEqual(model.predict_cooling_delta(2.5, 5), -0.15)
        self.assertIsNone(model.predict_cooling_delta(2.5, 10))
        model.outdoor_cooling = {("COLD", 0): (-0.2, 3), ("COLD", 1): (-0.4, 2)}
        self.assertIsNone(model.predict_cooling_delta(2.5, 5, outdoor_group="COLD"))
        model.outdoor_cooling["COLD", 1] = (-0.4, 3)
        self.assertAlmostEqual(model.predict_cooling_delta(2.5, 5, outdoor_group="COLD"), -0.3)

    def test_conditioned_cooling_uses_long_term_without_filling_missing_bins(self):
        from custom_components.adaptive_floor_heating.curve_memory import CURRENT_MAX_AGE
        model = CurveStandards()
        memory = model.outdoor_cooling_memory["COLD"]
        for now in range(8):
            memory.learn_conditioned_bucket(2, -.2, now)
            memory.learn_conditioned_bucket(3, -.4, now)
        self.assertEqual(set(memory.long_term), {2, 3})
        self.assertAlmostEqual(model.predict_cooling_delta(
            12.5, 5, outdoor_group="COLD", now=CURRENT_MAX_AGE + 8), -.3)
        self.assertIsNone(model.predict_cooling_delta(
            12.5, 10, outdoor_group="COLD", now=CURRENT_MAX_AGE + 8))

    def test_hybrid_summary_interpolates_supported_weather_or_global_bins(self):
        model = CurveStandards()
        for completed in range(8):
            for minutes, rise, outdoor in ((35, .5, -3), (40, .8, -3), (60, 1.5, -3)):
                model.learn_hybrid_residual({
                    "minutes": minutes, "peak": 22 + rise, "off": 22,
                    "outdoor": outdoor, "completed": completed,
                })
        self.assertAlmostEqual(model.predict_hybrid_summary(22, 37.5, -2, 8), 22.65)
        self.assertAlmostEqual(model.predict_hybrid_summary(22, 37.5, 5, 8), 22.65)
        self.assertIsNone(model.predict_hybrid_summary(22, 45, -2, 8))
        self.assertIsNone(model.predict_hybrid_summary(22, 25, -2, 8))

    def test_off_summaries_interpolate_measured_durations_instead_of_bin_centers(self):
        model = CurveStandards()
        for completed in range(8):
            for minutes, rise in ((37.4, 1), (42.4, 2)):
                sample = {"minutes": minutes, "peak": 22 + rise, "off": 22, "start": 22,
                          "outdoor": -2, "completed": completed}
                model.learn_hybrid_residual(sample)
                model.learn_runtime_rise(sample)
        _, (left, before), (right, after) = model.long_term_runtime_segment(1.5, -2, 8)
        self.assertAlmostEqual(left + (right-left) * (1.5-before) / (after-before), 39.9)
        self.assertAlmostEqual(model.predict_hybrid_summary(22, 39.9, -2, 8), 23.5)
        self.assertIsNone(model.predict_hybrid_summary(22, 35, -2, 8))

    def test_missing_runtime_lag_does_not_reduce_measured_response_delay(self):
        model = CurveStandards()
        model.load_runtime_samples([(35, 1.2, 20), (36, 1.2, 0), (37, 1.2, None)])
        self.assertEqual(len(model.runtime_samples), 3)
        self.assertIsNone(model.response_delay_minutes("WARM_HEATING"))
        model.load_runtime_samples([(35, 1.2, 20)] * 3 + [(36, 1.2, 0), (37, 1.2, None)])
        self.assertAlmostEqual(model.response_delay_minutes("WARM_HEATING"), 20)

    def test_decline_is_not_backdated_into_cooling_buckets(self):
        tracker = CurveTracker()
        tracker.seed(False, 20, 0)
        tracker.switch(True, 60)
        tracker.report_temperature(20.2, 360)
        tracker.switch(False, 660)
        tracker.report_temperature(20.4, 960)
        tracker.report_temperature(20.1, 1561)
        tracker.report_temperature(20.0, 2161)
        self.assertIsNone(tracker.cycle.peak_at)
        tracker.report_temperature(20.0, 2461)
        self.assertEqual(tracker.cycle.peak_at, 960)
        self.assertEqual(tracker.cycle.cooling_buckets[0], 0)
        self.assertEqual(tracker.cycle.cooling_buckets[1], 0)
        self.assertAlmostEqual(tracker.cycle.cooling_buckets[2], -0.3)
        self.assertEqual(tracker.cycle.cooling_buckets[3], 0)
        self.assertAlmostEqual(tracker.cycle.cooling_buckets[4], -0.1)
        tracker.advance(2760)
        self.assertEqual(tracker.cycle.cooling_buckets[5], 0)


class PlateauPeakTests(unittest.TestCase):
    """The observation limit: plateau accepted, everything else incomplete; related: history.py."""

    def test_recorded_plateau_is_accepted_at_the_limit_and_marked(self):
        tracker = heated_tracker(RECORDED_PLATEAU_OFF)
        for at, value in RECORDED_PLATEAU:
            tracker.report_temperature(value, OFF_AT + at)
            self.assertEqual(tracker.take_results(), [])
        tracker.advance(OFF_AT + SIX_HOURS - 1)
        self.assertEqual(tracker.take_results(), [])
        tracker.advance(OFF_AT + SIX_HOURS)
        heating, cooling = tracker.take_results()
        self.assertEqual(heating.end_reason, "PEAK_PLATEAU")
        self.assertEqual(heating.peak_method, "plateau")
        self.assertIsNone(heating.invalid_reason)
        self.assertEqual(heating.peak_at, OFF_AT + 7540.2)
        self.assertEqual(heating.peak_temperature, 24.07)
        self.assertAlmostEqual(heating.residual_rise, 24.07 - RECORDED_PLATEAU_OFF)
        self.assertEqual(heating.ended_at, OFF_AT + SIX_HOURS)
        self.assertTrue(heating.plateau["accepted"])
        self.assertAlmostEqual(heating.plateau["peak_age_minutes"], (SIX_HOURS - 7540.2) / 60)
        self.assertIsNone(heating.peak_confirmation_persist_minutes)
        self.assertIsNone(heating.peak_confirmation_extra_drop)
        # Heating bins stop at the peak; the OFF trajectory ends exactly at the stored rise.
        self.assertTrue(all((index + 1) * 300 <= heating.peak_at for index in heating.buckets))
        self.assertTrue(valid_profile(heating.off_profile))
        self.assertAlmostEqual(heating.off_profile["points"][-1][0], 7540.2 / 60)
        self.assertAlmostEqual(heating.off_profile["points"][-1][1], heating.residual_rise)
        self.assertEqual(CurveStandards().assess(heating), (True, "ACCEPTED"))
        # The maximum is older than the three-hour cooling window, so cooling closes at once.
        self.assertEqual((cooling.curve_type, cooling.end_reason), ("COOLING", "THREE_HOUR_TIMEOUT"))
        self.assertEqual(cooling.peak_method, "plateau")
        self.assertEqual(len(cooling.buckets), 36)
        # Three hours after the maximum (18340.2 s after OFF) the held value is 23.9.
        self.assertAlmostEqual(sum(cooling.buckets.values()), 23.9 - 24.07)
        self.assertEqual(cooling.ended_at, heating.peak_at + 3 * 3600)
        self.assertIsNone(tracker.cycle)

    def test_late_report_after_the_limit_is_not_plateau_evidence(self):
        tracker = heated_tracker(RECORDED_PLATEAU_OFF)
        for at, value in RECORDED_PLATEAU:
            tracker.report_temperature(value, OFF_AT + at)
        # No timer ran; a much higher value arrives two minutes after the limit.
        tracker.report_temperature(25.5, OFF_AT + SIX_HOURS + 120)
        heating, cooling = tracker.take_results()
        self.assertEqual(heating.end_reason, "PEAK_PLATEAU")
        self.assertEqual(heating.peak_temperature, 24.07)
        self.assertEqual(heating.ended_at, OFF_AT + SIX_HOURS + 120)
        # Held values inside the final hour (18000-21600 s after OFF), weighted by their duration.
        final_hour = ((373.2, 23.9), (91.1, 23.93), (80.5, 23.96), (221.0, 23.88), (281.2, 23.92),
                      (1144.8, 23.95), (602.4, 23.92), (805.8, 23.9))
        self.assertAlmostEqual(sum(seconds for seconds, _ in final_hour), 3600)
        self.assertAlmostEqual(heating.plateau["final_mean"],
                               sum(seconds * value for seconds, value in final_hour) / 3600)
        self.assertEqual(cooling.end_reason, "THREE_HOUR_TIMEOUT")

    def test_recent_plateau_keeps_the_cooling_segment_open(self):
        tracker = heated_tracker(24.0)
        peak_at = OFF_AT + 4.5 * 3600
        for at, value in ((3600, 24.3), (7200, 24.5), (peak_at - OFF_AT, 24.6), (17100, 24.5), (18000, 24.45)):
            tracker.report_temperature(value, OFF_AT + at)
        tracker.advance(OFF_AT + SIX_HOURS)
        heating, = tracker.take_results()
        self.assertEqual((heating.end_reason, heating.peak_at, heating.peak_temperature), ("PEAK_PLATEAU", peak_at, 24.6))
        self.assertAlmostEqual(heating.plateau["peak_age_minutes"], 90)
        cycle = tracker.cycle
        self.assertIsNotNone(cycle)
        self.assertEqual(len(cycle.cooling_buckets), 18)
        self.assertAlmostEqual(sum(cycle.cooling_buckets.values()), -0.15)
        # A real report continues the cooling record; the three-hour window ends it.
        tracker.report_temperature(24.4, OFF_AT + SIX_HOURS + 600)
        tracker.advance(peak_at + 3 * 3600)
        cooling, = tracker.take_results()
        self.assertEqual((cooling.end_reason, cooling.peak_method), ("THREE_HOUR_TIMEOUT", "plateau"))
        self.assertAlmostEqual(sum(cooling.buckets.values()), -0.2)

    def test_reference_still_rising_at_the_limit_stays_incomplete(self):
        tracker = heated_tracker(24.0)
        for minute in range(10, 360, 10):
            tracker.report_temperature(round(24.0 + minute * 0.003, 3), OFF_AT + minute * 60)
        tracker.advance(OFF_AT + SIX_HOURS)
        result, = tracker.take_results()
        self.assertEqual((result.end_reason, result.invalid_reason), ("PEAK_TIMEOUT", "INCOMPLETE_PEAK"))
        self.assertIsNone(result.peak_at)
        self.assertIsNone(result.peak_temperature)
        self.assertIsNone(result.peak_method)
        self.assertEqual(result.plateau["reason"], "PEAK_TOO_RECENT")
        self.assertFalse(result.plateau["accepted"])
        self.assertAlmostEqual(result.plateau["peak_age_minutes"], 10)
        self.assertAlmostEqual(result.observed_peak_temperature, 25.05)
        self.assertEqual(CurveStandards().assess(result), (False, "INCOMPLETE_PEAK"))
        self.assertIsNone(tracker.cycle)

    def test_second_climb_at_the_limit_stays_incomplete(self):
        tracker = heated_tracker(24.0)
        for at, value in ((3600, 24.6), (7200, 24.35), (14400, 24.35), (18000, 24.5)):
            tracker.report_temperature(value, OFF_AT + at)
        tracker.advance(OFF_AT + SIX_HOURS)
        result, = tracker.take_results()
        self.assertEqual((result.end_reason, result.invalid_reason), ("PEAK_TIMEOUT", "INCOMPLETE_PEAK"))
        self.assertEqual(result.plateau["reason"], "STILL_RISING")
        self.assertAlmostEqual(result.plateau["rise_c"], 0.15)

    def test_next_heating_before_the_limit_stays_incomplete(self):
        tracker = heated_tracker(RECORDED_PLATEAU_OFF)
        for at, value in RECORDED_PLATEAU[:16]:
            tracker.report_temperature(value, OFF_AT + at)
        tracker.switch(True, OFF_AT + 15300, start_reason="THRESHOLD_START")
        result, = tracker.take_results()
        self.assertEqual((result.end_reason, result.invalid_reason), ("NEXT_ON_BEFORE_PEAK", "INCOMPLETE_PEAK"))
        self.assertIsNone(result.peak_at)
        self.assertIsNone(result.peak_method)
        self.assertIsNone(result.plateau)

    def test_invalidated_or_unresponsive_cycle_is_never_a_plateau(self):
        tracker = heated_tracker(RECORDED_PLATEAU_OFF)
        for at, value in RECORDED_PLATEAU:
            tracker.report_temperature(value, OFF_AT + at)
        tracker.invalidate("MANUAL_TARGET_CHANGE")
        tracker.advance(OFF_AT + SIX_HOURS)
        result, = tracker.take_results()
        self.assertEqual((result.end_reason, result.invalid_reason), ("PEAK_TIMEOUT", "MANUAL_TARGET_CHANGE"))
        self.assertIsNone(result.peak_at)
        self.assertIsNone(result.plateau)
        # No measurable response to the heating: slow cooling from OFF is not a peak at OFF.
        idle = CurveTracker()
        idle.seed(False, 24, 0)
        idle.switch(True, 0)
        idle.switch(False, OFF_AT)
        for minute in range(40, 400, 10):
            idle.report_temperature(round(24 - minute * 0.0005, 4), minute * 60)
        idle.advance(OFF_AT + SIX_HOURS)
        result, = idle.take_results()
        self.assertEqual((result.end_reason, result.invalid_reason), ("PEAK_TIMEOUT", "INCOMPLETE_PEAK"))
        self.assertEqual(result.plateau["reason"], "NO_HEATING_RESPONSE")

    def test_shorter_observation_limit_needs_two_hours_for_a_plateau(self):
        tracker = CurveTracker(max_peak_wait_seconds=3600)
        tracker.seed(False, 23.7, 0)
        tracker.switch(True, 0)
        tracker.report_temperature(24.0, 1200)
        tracker.switch(False, OFF_AT, response_observed=True)
        tracker.report_temperature(23.9, OFF_AT + 600)
        tracker.advance(OFF_AT + 3600)
        result, = tracker.take_results()
        self.assertEqual((result.end_reason, result.invalid_reason), ("PEAK_TIMEOUT", "INCOMPLETE_PEAK"))
        self.assertEqual(result.plateau["reason"], "OBSERVATION_TOO_SHORT")

    def test_confirmed_fall_is_marked_as_fall(self):
        tracker = heated_tracker(24.0)
        for at, value in ((1800, 24.5), (3600, 24.3), (4500, 24.2)):
            tracker.report_temperature(value, OFF_AT + at)
        result, = tracker.take_results()
        self.assertEqual((result.end_reason, result.peak_method), ("PEAK_CONFIRMED", "fall"))
        self.assertEqual(result.peak_confirmation_persist_minutes, 15)
        self.assertIsNone(result.plateau)


if __name__ == "__main__":
    unittest.main()
