/** Only whole, contiguous, editable spans can make up a pronunciation. */
export function readingParts(readings, change) {
  const parts=readings.filter(r=>r.start<change.end && change.start<r.end);
  let cursor=change.start;
  for (const part of parts) {
    if (part.locked || part.confirmed || part.start!==cursor || part.end<=part.start) return [];
    cursor=part.end;
  }
  return cursor===change.end ? parts : [];
}

export function readingStatus(readings, change) {
  const parts=readingParts(readings,change);
  if (parts.length===1 && parts[0].reading===change.reading) return 'applied';
  const original=change.parts??[{start:change.start,end:change.end,reading:change.before}];
  if (parts.length && parts.length===original.length && parts.every((r,i)=>
    r.start===original[i].start && r.end===original[i].end && r.reading===original[i].reading)) return 'pending';
  return 'stale';
}

export function editReading(readings, change, restore=false, draft=false) {
  if (readingStatus(readings,change)!==(restore?'applied':'pending')) return readings;
  const parts=readingParts(readings,change);
  if (draft && parts.some(r=>r.provider!=='fugashi-unidic-lite')) return readings;
  const replacement=restore && change.parts ? change.parts : [{
    ...parts[0],end:change.end,reading:restore?change.before:change.reading,
    ...(draft?{provider:'audio-kana'}:{})
  }];
  const next=readings.slice();
  next.splice(next.indexOf(parts[0]),parts.length,...replacement);
  return next;
}
