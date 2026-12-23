export function compareLyrics(left: string, right: string): {
  same: boolean; leftCount: number; rightCount: number; mismatch: boolean;
  onlyLeft: {index: number; text: string}[]; onlyRight: {index: number; text: string}[];
  changed: {index: number; left: string; right: string}[];
};
export function issueLabel(code: string): string;
