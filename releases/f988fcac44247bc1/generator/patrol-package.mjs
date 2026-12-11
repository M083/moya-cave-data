import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { check, hash } from './core.mjs';
import { decode } from './package.mjs';

export function addPatrolRoute(cave, plan) {
  const { header, payload } = decode(cave);
  check(header.formatVersion === 2, 'A finalized cave is required for a patrol route');
  header.patrolRoute = plan;
  delete header.packageId;
  header.packageId = hash(JSON.stringify(header));

  const json = Buffer.from(JSON.stringify(header));
  const prefix = Buffer.alloc(Math.ceil((12 + json.length) / 4) * 4);
  prefix.write('MOYACAV2');
  prefix.writeUInt32LE(json.length, 8);
  json.copy(prefix, 12);
  const result = Buffer.concat([prefix, payload]);
  decode(result);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cavePath, routePath, outputPath] = process.argv.slice(2);
  check(cavePath !== outputPath, 'Write the patrol package to a separate file');
  writeFileSync(outputPath, addPatrolRoute(readFileSync(cavePath), JSON.parse(readFileSync(routePath, 'utf8'))));
}
