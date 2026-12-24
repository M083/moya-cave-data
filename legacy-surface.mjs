// Compatibility for the three immutable releases made before the grid-edge fix.
// Never edit the release. Drop only exact reversed pairs from the same marching
// cell in its transient V1 output, with their corresponding surface candidates.
import {createHash} from 'node:crypto';
import {copyFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';

const sha=b=>createHash('sha256').update(b).digest('hex');
export const legacyIds=new Set(['6e9f72c19c334dd5','f8604f1d9906a433','f988fcac44247bc1']);

export function repairFoldedCells(raw,decode) {
  const {header:h,payload}=decode(raw);
  assert.equal(h.formatVersion,1);
  assert.equal(h.candidateRecordBytes,40);
  const next=Buffer.allocUnsafe(payload.length);
  let offset=0, removed=0;
  for(const chunk of h.chunks) {
    const mesh=chunk.vertexByteOffset, records=chunk.candidateByteOffset;
    const drop=new Set();
    let vertex=mesh, cell=-1, faces=[];
    for(let i=0;i<chunk.candidateCount;i++) {
      const p=records+i*40;
      if(!(payload.readUInt32LE(p+4)&1)) continue;
      const group=Math.floor(payload.readUInt32LE(p)/5);
      if(cell!==group) { cell=group; faces=[]; }
      const points=[0,12,24].map(k=>payload.toString('hex',vertex+k,vertex+k+12));
      for(const prev of faces) {
        const j=prev.points.indexOf(points[0]);
        if(j<0 || prev.points[(j+1)%3]!==points[2] || prev.points[(j+2)%3]!==points[1]) continue;
        assert(new Set(points).size===3 && !drop.has(prev.p) && !drop.has(p),'Ambiguous folded cell');
        drop.add(prev.p); drop.add(prev.vertex); drop.add(p); drop.add(vertex);
      }
      faces.push({p,vertex,points});
      vertex+=36;
    }
    assert.equal(vertex,records,'Expected one surface candidate per triangle');
    chunk.vertexByteOffset=offset;
    for(let v=mesh;v<records;v+=36) if(!drop.has(v)) offset+=payload.copy(next,offset,v,v+36);
    chunk.candidateByteOffset=offset;
    for(let p=records;p<records+chunk.candidateCount*40;p+=40)
      if(!drop.has(p)) offset+=payload.copy(next,offset,p,p+40);
    chunk.vertexCount-=3*drop.size/2;
    chunk.candidateCount-=drop.size/2;
    removed+=drop.size/2;
  }
  if(!removed) return raw;
  h.vertexCount-=removed*3;
  h.candidateCount-=removed;
  h.emptyChunks=h.chunks.filter(c=>!c.vertexCount).length;
  const body=next.subarray(0,offset);
  h.payloadByteLength=body.length;
  h.payloadSha256=sha(body);
  delete h.packageId;
  h.packageId=sha(JSON.stringify(h));
  const json=Buffer.from(JSON.stringify(h)),prefix=Buffer.alloc(Math.ceil((12+json.length)/4)*4);
  prefix.write('MOYACAV1'); prefix.writeUInt32LE(json.length,8); json.copy(prefix,12);
  const result=Buffer.concat([prefix,body]);
  decode(result);
  console.log('Removed '+removed+' folded triangles for '+h.contentDateJst);
  return result;
}

// Run the original fauna algorithm with the current validator in a private
// workspace. The caller has verified the frozen sources and checks output again.
export function stageFauna(generator,temp) {
  for(const name of ['core.mjs','marching-table.json','placements.mjs','package.mjs','fauna-study.mjs'])
    copyFileSync(join(generator,name),join(temp,name));
  copyFileSync(new URL('./seams.mjs',import.meta.url),join(temp,'seams.mjs'));
  return join(temp,'fauna-study.mjs');
}
