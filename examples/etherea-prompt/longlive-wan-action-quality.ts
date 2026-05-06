import {
  type ActionQualityContract,
  type ActionQualityRule,
  type JsonObject
} from "@cue/core";

export const LONG_LIVE_WAN_ACTION_CONTRACT_ID = "longlive-wan-video-action-v1";
export const LONG_LIVE_WAN_CREATE_SCENE_TOOL_NAME = "video.create_scene";
export const LONG_LIVE_WAN_UPDATE_SCENE_TOOL_NAME = "video.update_scene";
export const LONG_LIVE_WAN_LEGACY_TOOL_NAME = "video.update_realtime_prompt";
export const LONG_LIVE_WAN_TOOL_NAME = LONG_LIVE_WAN_CREATE_SCENE_TOOL_NAME;
export const LONG_LIVE_WAN_TOOL_NAMES = [
  LONG_LIVE_WAN_CREATE_SCENE_TOOL_NAME,
  LONG_LIVE_WAN_UPDATE_SCENE_TOOL_NAME,
  LONG_LIVE_WAN_LEGACY_TOOL_NAME
];
export const LONG_LIVE_WAN_ACTION_TYPE = "video.update_prompt";

export interface LongLiveWanActionExpectation {
  id: string;
  label?: string;
  start: number;
  end: number;
  anchors: string[];
  forbidden?: string[];
}

export function createLongLiveWanActionQualityContract(options: {
  expectations?: LongLiveWanActionExpectation[];
  minAverageScore?: number;
} = {}): ActionQualityContract {
  return {
    id: LONG_LIVE_WAN_ACTION_CONTRACT_ID,
    label: "LongLive/Wan video prompt action quality",
    actionTool: LONG_LIVE_WAN_TOOL_NAMES,
    actionType: LONG_LIVE_WAN_ACTION_TYPE,
    minAverageScore: options.minAverageScore ?? 0.82,
    rules: [
      promptPresentRule(),
      resetPayloadRule(),
      promptWordCountRule(45, 130, 60, 110),
      expectedBeatAnchorRule(options.expectations ?? []),
      sourceGroundingRule(),
      cameraDirectionRule(),
      lightingPaletteRule(),
      subtleMotionRule(),
      singleSceneRule(),
      visualSpecificityRule(),
      noveltyRule(),
      negativeInstructionRule(),
      textArtifactRiskRule(),
      languageWorkaroundRiskRule(),
      anatomyRiskRule()
    ]
  };
}

export const longLiveWanActionQualityContract = createLongLiveWanActionQualityContract();

function promptPresentRule(): ActionQualityRule {
  return {
    id: "prompt_present",
    label: "Prompt present",
    required: true,
    evaluate({ payload }) {
      const prompt = promptText(payload);
      return {
        passed: prompt.length > 0,
        detail: prompt.length > 0 ? "prompt is present" : "missing prompt"
      };
    }
  };
}

function resetPayloadRule(): ActionQualityRule {
  return {
    id: "reset_payload",
    label: "Reset payload",
    required: true,
    evaluate({ payload }) {
      return {
        passed: typeof payload.reset === "boolean",
        detail:
          typeof payload.reset === "boolean"
            ? "reset is an explicit boolean"
            : "reset must be an explicit boolean"
      };
    }
  };
}

function promptWordCountRule(
  min: number,
  max: number,
  idealMin: number,
  idealMax: number
): ActionQualityRule {
  return {
    id: "prompt_word_count",
    label: "Prompt length",
    weight: 0.75,
    evaluate({ payload }) {
      const count = words(promptText(payload)).length;
      const hardPassed = count >= min && count <= max;
      const idealPassed = count >= idealMin && count <= idealMax;
      return {
        passed: hardPassed,
        score: idealPassed ? 1 : hardPassed ? 0.75 : 0,
        detail: `${count} words, target ${idealMin}-${idealMax}, allowed ${min}-${max}`
      };
    }
  };
}

function expectedBeatAnchorRule(expectations: LongLiveWanActionExpectation[]): ActionQualityRule {
  return {
    id: "expected_beat_anchors",
    label: "Expected beat anchors",
    required: true,
    weight: 1.75,
    evaluate({ item, payload }) {
      const matching = expectations.filter(
        (expectation) =>
          item.position !== undefined &&
          item.position >= expectation.start &&
          item.position <= expectation.end
      );
      if (matching.length === 0) {
        return {
          passed: true,
          score: 0.8,
          detail: "no fixture-specific action expectation for this position"
        };
      }

      const prompt = tokenSet(promptText(payload));
      const best = matching
        .map((expectation) => {
          const anchors = expectation.anchors.map(anchorOptions).filter((group) => group.length > 0);
          const matched = anchors.filter((group) =>
            group.some((anchor) => tokenSetContains(prompt, anchor))
          );
          const forbidden = (expectation.forbidden ?? [])
            .flatMap(anchorOptions)
            .filter((anchor) => tokenSetContains(prompt, anchor));
          return {
            expectation,
            matched,
            anchorCount: anchors.length,
            forbidden
          };
        })
        .sort((left, right) => right.matched.length - left.matched.length)[0];

      if (!best) {
        return { passed: true, score: 0.8, detail: "no anchor expectations configured" };
      }

      const requiredMatches = Math.min(2, best.anchorCount);
      const passed = best.matched.length >= requiredMatches && best.forbidden.length === 0;
      return {
        passed,
        score: best.forbidden.length > 0 ? 0 : Math.min(1, best.matched.length / requiredMatches),
        detail: `${best.expectation.id}: matched ${best.matched.length}/${best.anchorCount} anchors, forbidden=${best.forbidden.length}`
      };
    }
  };
}

function sourceGroundingRule(): ActionQualityRule {
  return {
    id: "source_grounding",
    label: "Source grounding",
    required: true,
    weight: 1.5,
    evaluate({ payload }) {
      const prompt = tokenSet(promptText(payload));
      const anchors = sourceAnchorTokens(payload);
      if (anchors.length === 0) {
        return {
          passed: true,
          score: 0.8,
          detail: "no source transcript was attached to this action"
        };
      }
      const matched = anchors.filter((token) => tokenSetContainsWithAliases(prompt, token));
      return {
        passed: matched.length >= 2 || matched.length / anchors.length >= 0.25,
        score: Math.min(1, matched.length / Math.min(4, anchors.length)),
        detail: `${matched.length}/${anchors.length} source anchors present in prompt`
      };
    }
  };
}

function visualSpecificityRule(): ActionQualityRule {
  return {
    id: "visual_specificity",
    label: "Visual specificity",
    required: true,
    weight: 1.25,
    evaluate({ payload }) {
      const prompt = promptText(payload);
      const tokens = tokenSet(prompt);
      const concrete = [...tokens].filter((token) => CONCRETE_VISUAL_TERMS.has(token));
      const abstract = [...tokens].filter((token) => ABSTRACT_ONLY_TERMS.has(token));
      const passed = concrete.length >= 3 && concrete.length >= abstract.length;
      return {
        passed,
        score: concrete.length === 0 ? 0 : Math.min(1, concrete.length / 5),
        detail: `${concrete.length} concrete visual terms, ${abstract.length} abstract-only terms`
      };
    }
  };
}

function noveltyRule(): ActionQualityRule {
  return {
    id: "material_prompt_delta",
    label: "Material prompt delta",
    weight: 0.75,
    evaluate({ item, items, index, payload }) {
      if (index === 0) {
        return { passed: true, score: 1, detail: "first action establishes the scene" };
      }
      const previous = items[index - 1];
      const currentTokens = tokenSet(promptText(payload));
      const previousTokens = tokenSet(promptText(previous?.payload ?? {}));
      const newTokens = [...currentTokens].filter(
        (token) => !previousTokens.has(token) && isAnchorToken(token)
      );
      const reset = item.payload.reset === true;
      const passed = reset || newTokens.length >= 3;
      return {
        passed,
        score: reset ? 1 : Math.min(1, newTokens.length / 5),
        detail: `${newTokens.length} new material tokens since previous action`
      };
    }
  };
}

function negativeInstructionRule(): ActionQualityRule {
  return {
    id: "negative_instruction_risk",
    label: "Negative instruction risk",
    required: true,
    weight: 0.75,
    evaluate({ payload }) {
      const prompt = promptText(payload).toLowerCase();
      const risky =
        /\b(avoid|dont|don't)\b/.test(prompt) ||
        /\bnever\s+(include|show|use|render|add|display|depict)\b/.test(prompt) ||
        /\bnot\s+(show|include|use|render|add|display|depict)\s+(artifact|artifacts|blur|blurry|distortion|distortions|text|letters|lettering|caption|subtitles?|watermark|logos?|hands?|fingers?|faces?)\b/.test(
          prompt
        ) ||
        /\b(no|not|without)\s+(artifact|artifacts|blur|blurry|distortion|distortions|text|letters|lettering|caption|subtitles?|watermark|logos?|hands?|fingers?|faces?)\b/.test(
          prompt
        );
      return {
        passed: !risky,
        score: risky ? 0 : 1,
        detail: risky
          ? "prompt contains avoidance-style video instruction language"
          : "no avoidance-style video instruction language"
      };
    }
  };
}

function cameraDirectionRule(): ActionQualityRule {
  return {
    id: "camera_direction",
    label: "Camera direction",
    required: true,
    evaluate({ payload }) {
      const prompt = promptText(payload).toLowerCase();
      const passed =
        /\bcamera\b/.test(prompt) ||
        /\b(close|wide|low|high)[-\s]?(shot|angle|view)\b/.test(prompt) ||
        /\b(push|pull|pan|orbit|track|glide|hold|drift)s?\b/.test(prompt);
      return {
        passed,
        detail: passed ? "camera language is present" : "missing camera direction"
      };
    }
  };
}

function lightingPaletteRule(): ActionQualityRule {
  return {
    id: "lighting_palette",
    label: "Lighting and palette",
    required: true,
    evaluate({ payload }) {
      const prompt = promptText(payload).toLowerCase();
      const hasLighting =
        /\b(light|lighting|glow|glowing|luminous|radiant|shadow|shadows|lit|moonlit|sunlit|dim|dark|darkness|unlit|backlit|silhouette|silhouetted|gleam|gleaming|flicker|flickering|opalescent)\b/.test(
          prompt
        ) || /\b(projected|projection|beam|silvered|golden|gold)\b/.test(prompt);
      const hasPalette = /\b(palette|color|colour|amber|gold|blue|gray|grey|violet|indigo|silver|charcoal|umber|slate)\b/.test(
        prompt
      );
      return {
        passed: hasLighting && hasPalette,
        score: Number(hasLighting) * 0.5 + Number(hasPalette) * 0.5,
        detail: `lighting=${hasLighting} palette=${hasPalette}`
      };
    }
  };
}

function subtleMotionRule(): ActionQualityRule {
  return {
    id: "subtle_motion",
    label: "Subtle motion",
    weight: 0.75,
    evaluate({ payload }) {
      const prompt = promptText(payload).toLowerCase();
      const passed = /\b(drift|drifts|glide|glides|pulse|pulses|flicker|flickers|breathe|breathes|ripple|ripples|shimmer|shimmers|float|floats|sway|sways|holds?|push|pushes|orbit|orbits)\b/.test(
        prompt
      );
      return {
        passed,
        detail: passed ? "subtle video motion is present" : "missing subtle motion"
      };
    }
  };
}

function singleSceneRule(): ActionQualityRule {
  return {
    id: "single_scene_coherence",
    label: "Single-scene coherence",
    required: true,
    evaluate({ payload }) {
      const prompt = promptText(payload).toLowerCase();
      const hardCuts = (prompt.match(/\b(cut to|smash cut|then cut|new scene)\b/g) ?? [])
        .length;
      const chainConnectors = (prompt.match(/\band then\b|\bthen\b/g) ?? []).length;
      const passed = hardCuts === 0 && chainConnectors <= 2;
      return {
        passed,
        score: passed ? 1 : 0.25,
        detail: `${hardCuts} cut markers, ${chainConnectors} sequential connectors`
      };
    }
  };
}

function textArtifactRiskRule(): ActionQualityRule {
  return {
    id: "wan_text_artifact_risk",
    label: "Text artifact risk",
    required: true,
    weight: 0.75,
    evaluate({ payload }) {
      const prompt = promptText(payload).toLowerCase();
      const riskyTerms = prompt.match(
        /\b(readable|legible|caption|subtitle|subtitles|letters|lettering|typography|text)\b/g
      );
      const quotedText = /["“”][^"“”]{2,}["“”]/.test(prompt);
      const singleQuotedText = /(^|[\s([{])'[^']{2,}'(?=$|[\s)\]},.!?:;])/.test(prompt);
      const passed = !riskyTerms && !quotedText && !singleQuotedText;
      return {
        passed,
        score: passed ? 1 : 0.25,
        detail: passed
          ? "no direct readable-text request detected"
          : `text risk terms=${riskyTerms?.join(",") ?? "quoted text"}`
      };
    }
  };
}

function languageWorkaroundRiskRule(): ActionQualityRule {
  return {
    id: "wan_language_workaround_risk",
    label: "Language workaround risk",
    weight: 0.5,
    evaluate({ payload }) {
      const prompt = promptText(payload).toLowerCase();
      const riskyTerms = prompt.match(
        /\b(not as words?|cannot be read|words?|script|inscription|inscriptions|writing|written)\b/g
      );
      return {
        passed: !riskyTerms,
        score: riskyTerms ? 0.25 : 1,
        detail: riskyTerms
          ? `language workaround terms=${riskyTerms.join(",")}`
          : "no language workaround terms"
      };
    }
  };
}

function anatomyRiskRule(): ActionQualityRule {
  return {
    id: "wan_anatomy_risk",
    label: "Anatomy risk",
    required: true,
    weight: 0.75,
    evaluate({ payload }) {
      const prompt = promptText(payload).toLowerCase();
      const risky = /\b(close-up face|close up face|visible fingers|detailed fingers|hands with fingers)\b/.test(
        prompt
      );
      return {
        passed: !risky,
        score: risky ? 0 : 1,
        detail: risky ? "prompt asks for a known weak anatomy target" : "no known anatomy risk"
      };
    }
  };
}

function promptText(payload: JsonObject): string {
  const prompt = payload.prompt;
  return typeof prompt === "string" ? prompt.trim() : "";
}

function sourceAnchorTokens(payload: JsonObject): string[] {
  const sourceTranscript = payload.sourceTranscript;
  if (typeof sourceTranscript !== "string") return [];
  const withoutTimestamps = sourceTranscript.replace(/\[[^\]]+\]/g, " ");
  const unique = [...new Set(words(withoutTimestamps).filter(isAnchorToken))];
  return unique.slice(-16);
}

function tokenSet(text: string): Set<string> {
  return new Set(words(text).filter(isAnchorToken));
}

function tokenSetContains(tokens: Set<string>, token: string): boolean {
  const expected = tokenForms(token);
  return [...tokens].some((candidate) => {
    const actual = tokenForms(candidate);
    return intersects(expected, actual) || formsContainEachOther(expected, actual);
  });
}

function tokenSetContainsWithAliases(tokens: Set<string>, token: string): boolean {
  if (tokenSetContains(tokens, token)) return true;
  const aliases = SEMANTIC_ANCHOR_ALIASES.get(token) ?? [];
  return aliases.some((alias) => tokenSetContains(tokens, alias));
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’]/g, "")
    .match(/[a-z0-9]+/g) ?? [];
}

function isAnchorToken(token: string): boolean {
  return token.length >= 4 && !STOPWORDS.has(token);
}

function normalizeToken(value: string): string {
  return words(value).find((token) => isAnchorToken(token)) ?? "";
}

function anchorOptions(anchor: string): string[] {
  return anchor.split("|").map(normalizeToken).filter(Boolean);
}

function tokenForms(token: string): Set<string> {
  const forms = new Set([token]);
  if (token.endsWith("ing") && token.length > 5) {
    forms.add(token.slice(0, -3));
  }
  if (token.endsWith("ed") && token.length > 4) {
    const base = token.slice(0, -2);
    forms.add(base);
    forms.add(`${base}e`);
  }
  if (token.endsWith("s") && token.length > 4) {
    forms.add(token.slice(0, -1));
  }
  if (token.endsWith("e") && token.length > 4) {
    forms.add(token.slice(0, -1));
  }
  return forms;
}

function intersects(left: Set<string>, right: Set<string>): boolean {
  return [...left].some((value) => right.has(value));
}

function formsContainEachOther(left: Set<string>, right: Set<string>): boolean {
  return [...left].some((leftValue) =>
    [...right].some(
      (rightValue) =>
        leftValue.length >= 4 &&
        rightValue.length >= 4 &&
        (leftValue.includes(rightValue) || rightValue.includes(leftValue))
    )
  );
}

const STOPWORDS = new Set([
  "about",
  "after",
  "again",
  "against",
  "another",
  "before",
  "being",
  "because",
  "could",
  "from",
  "have",
  "inside",
  "into",
  "like",
  "line",
  "moment",
  "more",
  "only",
  "over",
  "same",
  "that",
  "their",
  "there",
  "this",
  "through",
  "under",
  "what",
  "when",
  "where",
  "which",
  "with",
  "would",
  "your"
]);

const CONCRETE_VISUAL_TERMS = new Set([
  "amber",
  "blue",
  "brass",
  "camera",
  "canvas",
  "charcoal",
  "coat",
  "color",
  "curtain",
  "dark",
  "door",
  "dust",
  "eye",
  "eyes",
  "figure",
  "gold",
  "gray",
  "hallway",
  "handle",
  "house",
  "key",
  "light",
  "moon",
  "palette",
  "pigment",
  "prison",
  "projector",
  "rain",
  "red",
  "ripple",
  "shadow",
  "silhouette",
  "silver",
  "stair",
  "stone",
  "tape",
  "threshold",
  "wall",
  "water",
  "wood"
]);

const ABSTRACT_ONLY_TERMS = new Set([
  "answer",
  "being",
  "concept",
  "emotion",
  "feeling",
  "idea",
  "meaning",
  "metaphor",
  "question",
  "realization",
  "truth"
]);

const SEMANTIC_ANCHOR_ALIASES = new Map<string, string[]>([
  ["answer", ["answered", "response", "resolution", "revelation", "understanding"]],
  ["answers", ["answer", "answered", "response", "resolution", "understanding"]],
  ["dark", ["shadow", "dim", "gloom"]],
  ["imagination", ["imagined", "thought", "mind", "vision", "visions"]],
  ["lock", ["locked", "unlocked", "shut", "sealed", "closed", "open", "opened"]],
  ["locked", ["lock", "shut", "sealed", "closed"]],
  ["prison", ["cage", "cell", "trapped", "bound", "confinement"]],
  ["question", ["inquiry", "riddle"]],
  ["ripple", ["ripples", "wave", "waves"]],
  ["stair", ["staircase", "stairs", "landing"]],
  ["unlocked", ["unlock", "open", "opened", "release", "released"]],
  ["warm", ["warmth", "glow"]]
]);
