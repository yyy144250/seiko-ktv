import type {ReadingChange, ReviewLine} from '../src/types';
type Readings = ReviewLine['readings'];
export function readingParts(readings:Readings, change:ReadingChange):Readings;
export function readingStatus(readings:Readings, change:ReadingChange):'applied'|'pending'|'stale';
export function editReading(readings:Readings, change:ReadingChange, restore?:boolean, draft?:boolean):Readings;
export type ReadingChoice = {kind:'adopt'|'restore';change:ReadingChange} | {kind:'batch';changes:ReadingChange[]};
export function canBatchAdopt(line:ReviewLine, change:ReadingChange):boolean;
export function applyReadingChoice(lines:ReviewLine[], choice:ReadingChoice):ReviewLine[];
