// An oriented triangle surface has an oriented boundary: internal shared
// edges cancel, and neighboring chunks traverse their common contour oppositely.
const axes = ['x', 'y', 'z'];
function boundary(chunk, payload, axis, side) {
  const edges = new Map();
  for (let i = 0; i < chunk.vertexCount; i += 3) {
    const points = [];
    for (let j = 0; j < 3; j++) {
      const offset = chunk.vertexByteOffset + (i + j) * 12;
      const xyz = axes.map((_, k) => payload.readFloatLE(offset + k * 4));
      points.push(Math.abs(xyz[axis] - side) <= 1e-6
        ? xyz.filter((_, k) => k !== axis).map(v => Math.round(v * 100000)).join(',')
        : null);
    }
    for (let j = 0; j < 3; j++) {
      const a = points[j], b = points[(j + 1) % 3];
      if (a === null || b === null || a === b) continue;
      const key = a < b ? a + ':' + b : b + ':' + a;
      const count = (edges.get(key) ?? 0) + (a < b ? 1 : -1);
      if (count === 0) edges.delete(key);
      else edges.set(key, count);
    }
  }
  return edges;
}

export function checkSeams({header, payload}) {
  const key = position => axes.map(axis => position[axis]).join(',');
  const byPosition = new Map(header.chunks.map(chunk => [key(chunk.worldPosition), chunk]));
  let checkedFaces = 0, mismatchedFaces = 0;
  const examples = [];
  for (const chunk of header.chunks) for (const [index, axis] of axes.entries()) {
    const position = {...chunk.worldPosition};
    position[axis] += header.chunkPhysicalSize;
    const neighbor = byPosition.get(key(position));
    if (!neighbor) continue;
    checkedFaces++;
    const a = boundary(chunk, payload, index, header.chunkPhysicalSize);
    const b = boundary(neighbor, payload, index, 0);
    if (a.size !== b.size || [...a].some(([edge, count]) => b.get(edge) !== -count)) {
      mismatchedFaces++;
      if (examples.length < 5) examples.push({chunk:chunk.id, neighbor:neighbor.id, axis});
    }
  }
  return {checkedFaces, mismatchedFaces, examples};
}
