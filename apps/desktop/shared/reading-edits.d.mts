import type {ReadingChange, ReviewLine} from '../src/types';
type Readings = ReviewLine['readings'];
export function readingParts(readings:Readings, change:ReadingChange):Readings;
export function readingStatus(readings:Readings, change:ReadingChange):'applied'|'pending'|'stale';
export function editReading(readings:Readings, change:ReadingChange, restore?:boolean, draft?:boolean):Readings;
