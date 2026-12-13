"""Exercise the actual Nginx limiter against an isolated loopback dummy upstream.
Never connects to the live API or authenticates a real user.
"""
import http.server
import json
import pathlib
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request

SOURCE = pathlib.Path(__file__).resolve().parent
NGINX = shutil.which('nginx') or '/usr/sbin/nginx'

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header('Content-Length', '2')
        self.end_headers()
        self.wfile.write(b'ok')
    do_POST = do_GET
    def log_message(self, *args):
        pass

backend = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
thread = threading.Thread(target=backend.serve_forever, daemon=True)
thread.start()
with socket.socket() as sock:
    sock.bind(('127.0.0.1', 0))
    port = sock.getsockname()[1]
checks = []
try:
    with tempfile.TemporaryDirectory(prefix='maka-nginx-rate-test-') as directory:
        root = pathlib.Path(directory)
        conf = root/'nginx.conf'
        conf.write_text(f'''
pid {root}/nginx.pid;
error_log {root}/error.log;
events {{ worker_connections 128; }}
http {{
  access_log off;
  client_body_temp_path {root}/body;
  proxy_temp_path {root}/proxy;
  include {SOURCE}/login-rate-http.conf;
  server {{
    listen 127.0.0.1:{port};
    location /api/ {{
      include {SOURCE}/login-rate-location.conf;
      proxy_pass http://127.0.0.1:{backend.server_port};
    }}
    include {SOURCE}/login-rate-response.conf;
  }}
}}
''')
        subprocess.run([NGINX,'-t','-p',str(root),'-c',str(conf)],check=True,capture_output=True)
        subprocess.run([NGINX,'-p',str(root),'-c',str(conf)],check=True,capture_output=True)
        try:
            def request(path, method='POST', extra=None):
                req = urllib.request.Request(f'http://127.0.0.1:{port}'+path,method=method,headers=extra or {})
                try: response=urllib.request.urlopen(req,timeout=3)
                except urllib.error.HTTPError as error: response=error
                with response:
                    return response.status,dict(response.headers),response.read()
            for _ in range(50):
                try:
                    request('/api/auth/session','GET')
                    break
                except urllib.error.URLError: time.sleep(.05)
            statuses=[request('/api/auth/login')[0] for _ in range(12)]
            assert statuses[:11]==[200]*11 and statuses[-1]==429,statuses
            checks.append('Allows normal burst; limits repeated login requests')
            for path in ['/api/auth/login/','/api/AUTH/LOGIN','/api/auth/%6cogin','/api//auth/login','/api/auth/login?next=/uk']:
                status,headers,body=request(path)
                assert status==429,(path,status)
                assert headers.get('Retry-After')=='6'
                assert headers.get('Cache-Control')=='no-store'
                assert json.loads(body)['code']=='LOGIN_RATE_LIMITED'
            checks.append('Case, trailing slash, encoding and query do not bypass limit')
            assert request('/api/auth/login',extra={'X-Forwarded-For':'192.0.2.77'})[0]==429
            checks.append('Client supplied forwarding header does not bypass limit')
            for path,method in [('/api/auth/session','GET'),('/api/auth/logout','POST'),('/api/orders','POST'),('/api/admin/suppliers/7/mercedes-txt/upload','POST'),('/api/public/products','GET')]:
                assert request(path,method)[0]==200,(path,method)
            checks.append('Session, logout, orders, TXT upload and catalogue remain unthrottled')
            time.sleep(6.1)
            assert request('/api/auth/login')[0]==200
            checks.append('Login capacity recovers automatically')
        finally:
            subprocess.run([NGINX,'-p',str(root),'-c',str(conf),'-s','quit'],check=True,capture_output=True)
finally:
    backend.shutdown()
    backend.server_close()
print(json.dumps({'passed':checks,'liveApiRequests':0},ensure_ascii=False))
