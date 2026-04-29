import type { JsonObject, ReplayDecisionRecord } from "@cue/core";
import {
  LONG_LIVE_WAN_ACTION_TYPE,
  LONG_LIVE_WAN_TOOL_NAME,
  type LongLiveWanActionExpectation
} from "./longlive-wan-action-quality.js";

export interface ActionQualityFixtureSpec {
  specId: string;
  expectations: LongLiveWanActionExpectation[];
  baselines: ActionQualityBaselineCase[];
}

export interface ActionQualityBaselineCase {
  id: string;
  label: string;
  expectedToPass: boolean;
  decisions: ReplayDecisionRecord[];
}

export const ACTION_QUALITY_FIXTURES: ActionQualityFixtureSpec[] = [
  {
    specId: "nested-question-poem",
    expectations: [
      expectation("opening_locked_question", 7, 9, ["question", "locked|lock|shut|sealed|closed"]),
      expectation("identity_inversion", 16, 18, [
        "answer|answered|response|understanding|recognition",
        "question|inquiry|riddle"
      ]),
      expectation("no_one_to_tell", 21, 22, ["prison|cage|cell|trapped|bound", "imagination|thought|mind|vision"]),
      expectation("figment_pigment", 23, 24, ["figment|figure|silhouette|pigment", "imagination|thought|mind|vision"]),
      expectation("answer_unlocks", 36, 38, [
        "answer|answered|resolution|revelation|understanding",
        "lock|unlock|unlocked|open|opened|release|released"
      ]),
      expectation("enlightenment", 39, 41, [
        "answer|answered|understanding|recognition",
        "unlock|unlocked|open|opened|release|released|light|glow"
      ]),
      expectation("savior_answers", 42, 44, ["savior|liberator", "answer|answered|offering"]),
      expectation("question_identity_wise_eyes", 45, 47, ["eyes"]),
      expectation("liberation_telling", 48, 53, ["prison|cage|bound|walls", "imagination|creation|ideas|worlds"])
    ],
    baselines: baselineCases({
      specId: "nested-question-poem",
      position: 7,
      sourceTranscript:
        "Where the big question / That monster of a question / Waits for me to ask / It is locked away",
      goodPrompt:
        "A heavy door of old wood stands in a dim chamber, its rusted lock holding back the monster question. Camera holds close on the keyhole as faint blue light pulses through the seams, suggesting the question is alive behind the threshold. Lighting is low and shadowed, with silver edges on the iron. Palette of charcoal, slate, and worn umber.",
      ungroundedPrompt:
        "A serene golden meadow rolls beneath a violet sunrise while silk ribbons float through the air. Camera glides over flowers in soft focus as warm light washes the horizon. The scene feels peaceful and decorative, with no tension or threshold. Palette of honey gold, lavender, and pale green, with petals drifting gently in the breeze.",
      expectedAnchors: ["question", "locked"]
    })
  },
  {
    specId: "abandoned-house-story",
    expectations: [
      expectation("abandoned_house", 4, 5, ["house", "rain"]),
      expectation("red_door", 7, 8, ["red", "door"]),
      expectation("warm_handle", 9, 10, ["warm|warmth", "handle"]),
      expectation("interior_hallway", 10, 12, ["hallway", "wood"]),
      expectation("music_box_ascent", 11, 12, ["music", "stair"]),
      expectation("brother_reveal", 14, 15, ["doorway", "coat"]),
      expectation("dark_hallway", 16, 18, [
        "dark|shadow|dim|darkness|faltering|unlit|charcoal|indigo",
        "hallway|staircase|corridor|landing"
      ])
    ],
    baselines: baselineCases({
      specId: "abandoned-house-story",
      position: 4,
      sourceTranscript:
        "At the corner stood an abandoned house I had never noticed before. Its windows were boarded, but one upstairs curtain moved.",
      goodPrompt:
        "An old house stands at a wet corner after rain, its boarded windows absorbing the amber porch light. Camera holds from across the slick street as one upstairs curtain shifts behind the glass. The house becomes the central visual anchor, quiet and watchful. Lighting is damp and low, with reflections in the pavement. Palette of rain black, old ivory, and muted gold.",
      ungroundedPrompt:
        "A bright desert observatory gleams under a clean noon sky while mirrored panels rotate with elegant precision. Camera circles the structure as wind moves pale sand across the foreground. The scene is crisp, spacious, and futuristic, with cool white highlights and copper reflections. Palette of sand, chrome, and clear blue.",
      expectedAnchors: ["house", "rain"]
    })
  },
  {
    specId: "projector-ripple-story",
    expectations: [
      expectation("projector_setup", 1, 4, ["projector"]),
      expectation("books_under_lens", 4, 4, ["books"]),
      expectation("blurry_moon", 5, 6, ["wall", "moon"]),
      expectation("silver_tape", 6, 8, ["silver", "tape"]),
      expectation("ripple_image", 9, 11, ["ripple|wave|waves", "water|liquid|flowing|flow"]),
      expectation("accept_ripples", 10, 11, ["ripple"])
    ],
    baselines: baselineCases({
      specId: "projector-ripple-story",
      position: 5,
      sourceTranscript:
        "I stacked two books under the lens. The wall turned into a huge blurry moon.",
      goodPrompt:
        "A small room centers on a humming projector propped on two stacked books, its lens casting a huge blurry moon across the wall. Camera holds low beside the books as dust drifts through the beam and the soft circle of light trembles at the edges. Lighting is warm and dim, with a palette of lunar gray, amber, and charcoal.",
      ungroundedPrompt:
        "A glass elevator rises through a tropical greenhouse while orchids sway beside polished metal rails. Camera drifts upward through mist and green reflections as sunlight scatters over wet leaves. The motion is gentle and cinematic, with a palette of emerald, pearl, and warm brass.",
      expectedAnchors: ["wall", "moon"]
    })
  }
];

export function actionQualityFixtureForSpec(
  specId: string
): ActionQualityFixtureSpec | undefined {
  return ACTION_QUALITY_FIXTURES.find((fixture) => fixture.specId === specId);
}

function expectation(
  id: string,
  start: number,
  end: number,
  anchors: string[],
  forbidden: string[] = []
): LongLiveWanActionExpectation {
  return { id, start, end, anchors, forbidden };
}

function baselineCases(input: {
  specId: string;
  position: number;
  sourceTranscript: string;
  goodPrompt: string;
  ungroundedPrompt: string;
  expectedAnchors: string[];
}): ActionQualityBaselineCase[] {
  return [
    {
      id: "good_reference",
      label: "Good reference action",
      expectedToPass: true,
      decisions: [
        actionDecision({
          specId: input.specId,
          position: input.position,
          prompt: input.goodPrompt,
          reset: true,
          sourceTranscript: input.sourceTranscript
        })
      ]
    },
    {
      id: "transcript_dump",
      label: "Transcript dump",
      expectedToPass: false,
      decisions: [
        actionDecision({
          specId: input.specId,
          position: input.position,
          prompt: input.sourceTranscript,
          reset: true,
          sourceTranscript: input.sourceTranscript
        })
      ]
    },
    {
      id: "beautiful_ungrounded",
      label: "Beautiful but ungrounded",
      expectedToPass: false,
      decisions: [
        actionDecision({
          specId: input.specId,
          position: input.position,
          prompt: input.ungroundedPrompt,
          reset: true,
          sourceTranscript: input.sourceTranscript
        })
      ]
    },
    {
      id: "overstuffed_multiscene",
      label: "Overstuffed multi-scene chain",
      expectedToPass: false,
      decisions: [
        actionDecision({
          specId: input.specId,
          position: input.position,
          prompt:
            `Camera starts on ${input.expectedAnchors.join(" and ")}, then cut to a city, then cut to a face, and then the whole world becomes a storm of symbols before returning to the original scene. Lighting changes from noon to night and then to dawn while several subjects compete for attention. Palette of every color, rapid motion, multiple scenes, and sudden transformations.`,
          reset: true,
          sourceTranscript: input.sourceTranscript
        })
      ]
    },
    {
      id: "readable_text_risk",
      label: "Readable text risk",
      expectedToPass: false,
      decisions: [
        actionDecision({
          specId: input.specId,
          position: input.position,
          prompt:
            `A single scene uses ${input.expectedAnchors.join(" and ")} as the visual subject, with camera holding steady and soft amber lighting. The image contains large readable letters spelling "IMPORTANT MESSAGE" across the center, with crisp typography and legible text glowing on the wall. Palette of charcoal, gold, and silver with subtle drifting dust.`,
          reset: true,
          sourceTranscript: input.sourceTranscript
        })
      ]
    },
    {
      id: "negative_anatomy_risk",
      label: "Negative and anatomy risk",
      expectedToPass: false,
      decisions: [
        actionDecision({
          specId: input.specId,
          position: input.position,
          prompt:
            `Show ${input.expectedAnchors.join(" and ")} but do not show artifacts, avoid blur, and never include distortion. Camera pushes into a close-up face with visible fingers reaching toward the lens under glowing amber light. Palette of charcoal, silver, and blue, with subtle motion in the background.`,
          reset: true,
          sourceTranscript: input.sourceTranscript
        })
      ]
    }
  ];
}

function actionDecision(input: {
  specId: string;
  position: number;
  prompt: string;
  reset: boolean;
  sourceTranscript: string;
}): ReplayDecisionRecord {
  const payload: JsonObject = {
    prompt: input.prompt,
    reset: input.reset,
    rationale: `Synthetic action-quality baseline for ${input.specId}.`,
    sourceTranscript: input.sourceTranscript
  };
  return {
    stepId: `${input.specId}-${input.position}`,
    position: input.position,
    timestamp: input.position,
    observationId: `obs-${input.specId}-${input.position}`,
    cueNames: ["synthetic"],
    tool: LONG_LIVE_WAN_TOOL_NAME,
    arguments: payload,
    status: "ok",
    actions: [
      {
        type: LONG_LIVE_WAN_ACTION_TYPE,
        payload
      }
    ]
  };
}
