import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {todayUtc,addDays,slotPath} from './calendar.mjs';
import {readPublic,publicationIndex,validatePackage,reportCoverage} from './delivery.mjs';

const date=todayUtc();
const ids=JSON.parse(readFileSync(new URL('./releases.json',import.meta.url)));
assert(ids.length>0 && ids.every(id=>/^[0-9a-f]{16}$/.test(id)));
const manifest=JSON.parse(await readPublic('manifest.json'));
const index=publicationIndex(manifest);
const status=reportCoverage('Public availability',date,ids,manifest.packages);
let broken=0;
for(const id of ids) {
  const dir=new URL('./releases/'+id+'/',import.meta.url);
  const release=JSON.parse(readFileSync(new URL('release.json',dir)));
  assert.equal(release.releaseId,id);
  const {decode}=await import(new URL('generator/package.mjs',dir));
  const {dailySeed}=await import(new URL('generator/core.mjs',dir));
  for(const day of [date,addDays(date,1)]) {
    const path=slotPath(id,day);
    try {
      const info=index.get(path);
      assert.equal(info?.date,day,'No matching entry');
      validatePackage(await readPublic(path),info,{release,date:day,decode,dailySeed});
      console.log('PASS '+day+' '+path+' '+info.sha256);
    } catch(error) {
      broken++;
      console.error('::error::Unavailable '+day+' '+path);
      console.error(error.message);
    }
  }
}
if(broken || status.consecutive<3) {
  console.error('::error::Verify today and tomorrow and restore at least three consecutive UTC days including today');
  process.exitCode=1;
}
