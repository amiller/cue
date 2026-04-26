import unittest

from cue_harness import (
    ConversationState,
    PunctuationHeartbeat,
    SilenceHeartbeat,
    WordCountHeartbeat,
    tick_observation,
    transcript_observation,
)


class HeartbeatTests(unittest.TestCase):
    def test_punctuation_fires_on_sentence_end(self):
        state = ConversationState()
        observation = transcript_observation("This is done.", timestamp=1)
        state.append_observation(observation)

        heartbeat = PunctuationHeartbeat().maybe_fire(observation, state)

        self.assertIsNotNone(heartbeat)
        self.assertEqual(heartbeat.name, "punctuation")

    def test_word_count_fires_after_threshold(self):
        state = ConversationState()
        policy = WordCountHeartbeat(threshold=3)

        first = transcript_observation("one two", timestamp=1)
        state.append_observation(first)
        self.assertIsNone(policy.maybe_fire(first, state))

        second = transcript_observation("three four", timestamp=2)
        state.append_observation(second)
        heartbeat = policy.maybe_fire(second, state)

        self.assertIsNotNone(heartbeat)
        self.assertEqual(heartbeat.metadata["word_delta"], 4)

    def test_silence_fires_on_tick(self):
        state = ConversationState()
        policy = SilenceHeartbeat(silence_seconds=5)

        speech = transcript_observation("hello", timestamp=10)
        state.append_observation(speech)
        self.assertIsNone(policy.maybe_fire(speech, state))

        tick = tick_observation(timestamp=16)
        state.append_observation(tick)
        heartbeat = policy.maybe_fire(tick, state)

        self.assertIsNotNone(heartbeat)
        self.assertEqual(heartbeat.name, "silence")


if __name__ == "__main__":
    unittest.main()

