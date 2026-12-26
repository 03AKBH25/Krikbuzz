export function isCurrentMatchGeneration(result, snapshot) {
  return Boolean(
    result
    && snapshot
    && result.instanceId === snapshot.instanceId
    && result.generation === snapshot.generation,
  );
}
