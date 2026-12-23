export function lyricGroups(line: {surface: string; readings?: {start: number; end: number; reading: string}[]}): string[];
export function groupWindows(line: {
  surface: string; startUs: number | null; endUs: number | null;
  readings?: {start: number; end: number; reading: string}[];
  words?: {text: string; startUs: number; endUs: number}[];
}): {startUs: number; endUs: number}[] | null;
export function groupProgress(line: {
  surface: string; startUs: number | null; endUs: number | null;
  readings?: {start: number; end: number; reading: string}[];
  words?: {text: string; startUs: number; endUs: number}[];
}, groupIndex: number, groupCount: number, positionUs: number): number;
