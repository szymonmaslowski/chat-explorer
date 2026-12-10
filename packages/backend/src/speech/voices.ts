export interface SystemVoice {
  identifier: string;
  language: string;
  quality: number;
}

export interface SpeechInspection {
  language: string | null;
  voices: SystemVoice[];
  preferredVoice: string | null;
}

export interface SpeakingVoice {
  language: string | null;
  identifier: string | null;
}

// Only these are regular voices `say` can use: the others are novelty voices (Bells, Zarvox),
// the robotic Eloquence voices, or Siri voices, which `say` cannot open.
const regularVoicePrefix = 'com.apple.voice.';

export const primaryLanguage = (language: string) => language.split(/[-_]/)[0]!.toLowerCase();

// Reading aloud supports only these. Detection that picks any other language (a short or mixed
// message can look Dutch) makes an engine read English text with the wrong voice.
export const speechLanguages = ['en', 'pl'] as const;
const fallbackLanguage = 'en';

// Whatever was detected, an engine only ever gets Polish or English. Anything else, or nothing,
// is English.
export function limitToSpeechLanguages(inspection: SpeechInspection): SpeechInspection {
  const detected = inspection.language && primaryLanguage(inspection.language);
  const language = (speechLanguages as readonly string[]).includes(detected ?? '')
    ? detected!
    : fallbackLanguage;
  return {
    ...inspection,
    language,
    // The system's preferred voice was chosen for the detected language.
    preferredVoice: language === detected ? inspection.preferredVoice : null,
  };
}

export function chooseVoice({ language, voices, preferredVoice }: SpeechInspection): SpeakingVoice {
  if (!language) return { language: null, identifier: null };
  const [best] = voices
    .filter(
      (voice) =>
        voice.identifier.startsWith(regularVoicePrefix) &&
        primaryLanguage(voice.language) === language,
    )
    .sort(
      (first, second) =>
        second.quality - first.quality ||
        Number(second.identifier === preferredVoice) -
          Number(first.identifier === preferredVoice) ||
        first.identifier.localeCompare(second.identifier),
    );
  return { language, identifier: best?.identifier ?? null };
}
