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
  // A surface can cross the grid edge diagonally or touch it and turn
  // back on the same side. Check actual incidences in all four chunks,
  // not just the net count (a folded double triangle also nets to zero).
  function gridEdge(edge, left, right, chunk, index, axis, neighbor) {
    if (Math.abs(left)+Math.abs(right)!==1) return false;
    const [a,b]=edge.split(':').map(p=>p.split(',').map(Number));
    const size=header.chunkPhysicalSize;
    const j=a.findIndex((v,i)=>v===b[i] && (v===0 || v===Math.round(size*100000)));
    if (j<0) return false;
    const across=axes.filter((_,i)=>i!==index)[j];
    const acrossIndex=axes.indexOf(across), along=3-index-acrossIndex;
    const line=chunk.worldPosition[across]+(a[j]===0?0:size);
    const ends=[a[1-j],b[1-j]].sort((x,y)=>x-y);
    const position={...chunk.worldPosition};
    position[across]+=a[j]===0 ? -size : size;
    const otherLeft=byPosition.get(key(position));
    position[axis]+=size;
    const otherRight=byPosition.get(key(position));
    if (!otherLeft || !otherRight) return false;
    const hits=[];
    for(const [part,side] of [[chunk,size],[neighbor,0],[otherLeft,size],[otherRight,0]]) {
      const fixed=line-part.worldPosition[across];
      for(let i=0;i<part.vertexCount;i+=3) {
        const points=[0,1,2].map(n=>axes.map((_,k)=>
          payload.readFloatLE(part.vertexByteOffset+(i+n)*12+k*4)));
        for(let n=0;n<3;n++) {
          const p=points[n], q=points[(n+1)%3];
          if(p[index]!==side || q[index]!==side || p[acrossIndex]!==fixed || q[acrossIndex]!==fixed) continue;
          if(Math.round(Math.min(p[along],q[along])*100000)!==ends[0] ||
             Math.round(Math.max(p[along],q[along])*100000)!==ends[1]) continue;
          hits.push([part,p[along],q[along]]);
        }
      }
    }
    return hits.length===2 && hits[0][0]!==hits[1][0] &&
      hits[0][1]===hits[1][2] && hits[0][2]===hits[1][1];
  }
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
    if ([...new Set([...a.keys(),...b.keys()])].some(edge=>{
      const left=a.get(edge) ?? 0, right=b.get(edge) ?? 0;
      return left+right!==0 && !gridEdge(edge,left,right,chunk,index,axis,neighbor);
    })) {
      mismatchedFaces++;
      if (examples.length < 5) examples.push({chunk:chunk.id, neighbor:neighbor.id, axis});
    }
  }
  return {checkedFaces, mismatchedFaces, examples};
}
