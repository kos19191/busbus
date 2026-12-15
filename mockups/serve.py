"""Отдаёт макет виджета по любому адресу.

Зачем: предпросмотр открывает корень порта, а переадресация
<meta http-equiv="refresh"> внутри iframe иногда не срабатывает —
поэтому корень и есть макет.
"""
import http.server
import os

ROOT = os.path.dirname(os.path.abspath(__file__))
MOCK = os.path.join(ROOT, "widget-mock.html")


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split("?")[0]
        if path in ("/", "/index.html", "/widget-mock.html", "/mock"):
            body = open(MOCK, "rb").read()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_error(404)

    def log_message(self, *args):
        pass


http.server.ThreadingHTTPServer(("0.0.0.0", 8000), Handler).serve_forever()
