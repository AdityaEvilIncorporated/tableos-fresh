// A local update feed for the Windows CI drill: serves one folder (latest.yml, installers, .sig files) over HTTP.
// Usage: node tools/updates/feed-server.mjs <folder> <port>
import { createReadStream, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const [dirArg, portArg] = process.argv.slice(2);
const root = path.resolve(dirArg);
http
  .createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url ?? '/', 'http://feed').pathname).replace(/^\/+/, '');
    const file = path.resolve(root, name);
    let size = -1;
    try {
      if (file.startsWith(root + path.sep)) size = statSync(file).isFile() ? statSync(file).size : -1;
    } catch {
      size = -1;
    }
    console.log(`${new Date().toISOString()} ${req.method} /${name} ${size < 0 ? 404 : 200}`);
    if (size < 0) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'content-length': size, 'content-type': name.endsWith('.yml') ? 'text/yaml' : 'application/octet-stream', 'cache-control': 'no-store' });
    if (req.method === 'HEAD') res.end();
    else createReadStream(file).pipe(res);
  })
  .listen(Number(portArg), '127.0.0.1', () => console.log(`Update feed on http://127.0.0.1:${portArg} from ${root}`));
