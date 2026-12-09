export function needsSeekablePreview(duration, savedDuration) {
  if (!Number.isFinite(duration) || duration <= 0) return true;
  return savedDuration > 0 && Math.abs(duration - savedDuration) > Math.max(2, savedDuration * 0.05);
}
