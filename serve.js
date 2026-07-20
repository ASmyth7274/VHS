/* CAT-9 dev server.
   Serves the PWA over HTTPS (required — iOS will not hand over the camera,
   a service worker or Add-to-Home-Screen on a plain-http LAN origin).
   A self-signed cert covering localhost + every LAN IP is generated on first run.

   Run:  node serve.js
*/
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = __dirname;
const CERT_DIR = path.join(ROOT, '.certs');
const KEY = path.join(CERT_DIR, 'key.pem');
const CRT = path.join(CERT_DIR, 'cert.pem');
const HTTPS_PORT = 8443;
const HTTP_PORT = 8080;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function lanIPs(){
  const out = [];
  for(const list of Object.values(os.networkInterfaces() || {})){
    for(const ni of list || []){
      if(ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}

function findOpenSSL(){
  const candidates = [
    'openssl',
    'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files (x86)\\Git\\usr\\bin\\openssl.exe'
  ];
  for(const c of candidates){
    try { execFileSync(c, ['version'], { stdio: 'ignore' }); return c; }
    catch(e){ /* next */ }
  }
  return null;
}

function ensureCert(){
  if(fs.existsSync(KEY) && fs.existsSync(CRT)) return true;
  const ssl = findOpenSSL();
  if(!ssl){
    console.error('\n  openssl not found — cannot create the HTTPS certificate.');
    console.error('  Install Git for Windows (ships openssl) or add openssl to PATH.\n');
    return false;
  }
  fs.mkdirSync(CERT_DIR, { recursive: true });

  const ips = lanIPs();
  const alt = ['DNS:localhost', 'IP:127.0.0.1', ...ips.map(ip => 'IP:' + ip)].join(',');
  const cnf = path.join(CERT_DIR, 'openssl.cnf');
  fs.writeFileSync(cnf, [
    '[req]',
    'distinguished_name = dn',
    'x509_extensions = ext',
    'prompt = no',
    '[dn]',
    'CN = CAT-9 Dev',
    '[ext]',
    'subjectAltName = ' + alt,
    'basicConstraints = critical,CA:TRUE',
    'keyUsage = digitalSignature,keyEncipherment,keyCertSign'
  ].join('\n'));

  console.log('  generating self-signed certificate for: ' + alt);
  execFileSync(ssl, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', KEY, '-out', CRT,
    '-days', '825', '-config', cnf
  ], { stdio: 'ignore' });
  return true;
}

function serve(req, res){
  let url = decodeURIComponent((req.url || '/').split('?')[0]);
  if(url === '/' || url === '') url = '/index.html';
  const file = path.join(ROOT, path.normalize(url).replace(/^[\\/]+/, ''));

  if(!file.startsWith(ROOT)){ res.writeHead(403).end('forbidden'); return; }

  fs.readFile(file, (err, data) => {
    if(err){ res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found: ' + url); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      // never let the phone serve a stale build off the HTTP cache during dev
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Service-Worker-Allowed': '/'
    });
    res.end(data);
  });
}

const ips = lanIPs();
const line = '─'.repeat(58);

if(ensureCert()){
  https.createServer({ key: fs.readFileSync(KEY), cert: fs.readFileSync(CRT) }, serve)
    .listen(HTTPS_PORT, '0.0.0.0', () => {
      console.log('\n' + line);
      console.log('  CAT-9 dev server');
      console.log(line);
      console.log('  HTTPS (use this on the iPhone — camera needs it):');
      console.log(`    https://localhost:${HTTPS_PORT}`);
      for(const ip of ips) console.log(`    https://${ip}:${HTTPS_PORT}`);
      console.log('');
      console.log('  Safari will warn about the certificate the first time:');
      console.log('    Show Details -> visit this website -> Visit Website');
      console.log(line + '\n');
    });
}

http.createServer(serve).listen(HTTP_PORT, '0.0.0.0', () => {
  console.log(`  HTTP (desktop testing only): http://localhost:${HTTP_PORT}\n`);
});
