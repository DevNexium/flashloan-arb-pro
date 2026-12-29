/** Return the visible row range and spacer heights for a variable-height table. */
export function rowWindow(heights, scrollTop, viewportHeight, overscan = 5) {
  const offsets = [0];
  for (const height of heights) offsets.push(offsets.at(-1) + Math.max(1, Number(height) || 1));
  const total = offsets.at(-1);
  const top = Math.max(0, Math.min(Number(scrollTop) || 0, total));
  const bottom = top + Math.max(1, Number(viewportHeight) || 1);
  let first = 0;
  while (first < heights.length && offsets[first + 1] <= top) first++;
  let last = first;
  while (last < heights.length && offsets[last] < bottom) last++;
  const start = Math.max(0, first - overscan);
  const end = Math.min(heights.length, last + overscan);
  return { start, end, before: offsets[start], after: total - offsets[end] };
}
