export function reviewToSrt(review: {
  showRomaji?: boolean; showTranslation?: boolean; showChorus?: boolean;
  lines: {surface: string; startUs: number | null; endUs: number | null; translation?: string; chorus?: string; romaji?: string; readings?: {start: number; end: number; reading: string}[]}[];
}): string;
