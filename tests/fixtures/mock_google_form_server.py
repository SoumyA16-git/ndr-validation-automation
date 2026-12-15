"""Local mock Google Form HTTP server mirroring DAILY NDR VALIDATION screenshots."""

from __future__ import annotations

import json
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List


RECORDED_SUBMISSIONS: List[Dict[str, Any]] = []


def render_step1(mode: str) -> str:
    if mode == "captcha":
        return """<!DOCTYPE html>
<html><head><title>DAILY NDR VALIDATION - Google Forms</title></head>
<body>
  <div role="heading" aria-level="1">DAILY NDR VALIDATION</div>
  <iframe title="reCAPTCHA" src="about:blank" style="width:300px;height:80px;"></iframe>
</body></html>"""

    if mode == "auth":
        return """<!DOCTYPE html>
<html><head><title>Sign in</title></head>
<body><p>You need permission to access this form.</p></body></html>"""

    if mode == "changed":
        return """<!DOCTYPE html>
<html><head><title>UNRELATED SURVEY</title></head>
<body>
  <div role="heading" aria-level="1">UNRELATED SURVEY</div>
  <div role="listitem"><div role="heading">Favorite Color *</div><input type="text"></div>
</body></html>"""

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>DAILY NDR VALIDATION - Google Forms</title>
  <style>
    body {{ font-family: Roboto, Arial, sans-serif; background: #f0ebf8; margin: 0; padding: 24px; }}
    .card {{ background: #fff; border: 1px solid #dadce0; border-radius: 8px; max-width: 640px; margin: 0 auto 12px; padding: 20px; }}
    [role="radio"] {{ display: block; padding: 6px 8px; cursor: pointer; }}
    [role="radio"][aria-checked="true"] {{ font-weight: bold; color: #1a73e8; }}
    [role="button"] {{ display: inline-block; padding: 8px 18px; border: 1px solid #dadce0; border-radius: 4px; cursor: pointer; background: #fff; }}
  </style>
</head>
<body data-canonical-form-id="mock:daily-ndr-validation">
  <div class="card">
    <div role="heading" aria-level="1">DAILY NDR VALIDATION</div>
    <p>* Indicates required question</p>
  </div>

  <div class="card" role="listitem">
    <div role="heading" aria-level="3" aria-required="true">Shipment type *</div>
    <div role="radiogroup">
      <div role="radio" tabindex="0" aria-checked="false" data-value="Forward Shipment" aria-label="Forward Shipment">Forward Shipment</div>
      <div role="radio" tabindex="0" aria-checked="false" data-value="Reverse Pickup" aria-label="Reverse Pickup">Reverse Pickup</div>
    </div>
  </div>

  <div style="max-width:640px;margin:0 auto;">
    <div role="button" tabindex="0" id="nextBtn">Next</div>
  </div>

  <script>
    const mode = {json.dumps(mode)};
    document.querySelectorAll('[role="radio"]').forEach(r => {{
      r.addEventListener('click', () => {{
        document.querySelectorAll('[role="radio"]').forEach(o => o.setAttribute('aria-checked', 'false'));
        r.setAttribute('aria-checked', 'true');
      }});
    }});
    document.getElementById('nextBtn').addEventListener('click', () => {{
      const chosen = document.querySelector('[role="radio"][aria-checked="true"]');
      if (!chosen) return;
      const val = chosen.getAttribute('data-value');
      if (val === 'Forward Shipment') {{
        window.location.href = '/forms/d/e/MOCK_DAILY_NDR/viewform?step=2&mode=' + encodeURIComponent(mode);
      }} else {{
        window.location.href = '/forms/d/e/MOCK_DAILY_NDR/viewform?step=rev&mode=' + encodeURIComponent(mode);
      }}
    }});
  </script>
</body>
</html>"""


def render_step2(mode: str) -> str:
    dc_options = ["DC_BLR_01", "DC_MUM_03"] if mode == "missing_dropdown" else ["DC_BLR_01", "DC_DEL_02", "DC_MUM_03"]
    reasons = [
        "Customer refused to give the OTP",
        "Customer requested for future delivery",
        "Customer unavailable / not reachable",
        "Fake Order",
        "Misroute",
        "Out of delivery area",
        "Payment amount dispute",
    ]
    dc_html = "\n".join(
        f'<div role="option" aria-selected="false" data-value="{opt}">{opt}</div>'
        for opt in dc_options
    )
    reason_html = "\n".join(
        f'<div role="radio" tabindex="0" aria-checked="false" data-value="{r}" aria-label="{r}">{r}</div>'
        for r in reasons
    )
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>DAILY NDR VALIDATION - Google Forms</title>
  <style>
    body {{ font-family: Roboto, Arial, sans-serif; background: #f0ebf8; margin: 0; padding: 24px; }}
    .card {{ background: #fff; border: 1px solid #dadce0; border-radius: 8px; max-width: 640px; margin: 0 auto 12px; padding: 20px; }}
    .section-banner {{ background: #673ab7; color: #fff; padding: 10px 16px; border-radius: 8px 8px 0 0; max-width: 640px; margin: 0 auto; }}
    [role="listbox"] {{ border: 1px solid #dadce0; padding: 8px; width: 220px; cursor: pointer; position: relative; }}
    .dropdown-menu {{ display: none; border: 1px solid #dadce0; background: #fff; margin-top: 4px; }}
    .dropdown-menu.open {{ display: block; }}
    [role="option"] {{ padding: 6px 10px; cursor: pointer; }}
    [role="option"][aria-selected="true"] {{ background: #e8f0fe; font-weight: bold; }}
    [role="radio"] {{ display: block; padding: 5px 8px; cursor: pointer; }}
    [role="radio"][aria-checked="true"] {{ font-weight: bold; color: #1a73e8; }}
    [role="button"] {{ display: inline-block; padding: 8px 18px; border: 1px solid #dadce0; border-radius: 4px; cursor: pointer; background: #fff; }}
  </style>
</head>
<body data-canonical-form-id="mock:daily-ndr-validation">
  <div class="card">
    <div role="heading" aria-level="1">DAILY NDR VALIDATION</div>
  </div>
  <div class="section-banner"><div role="heading" aria-level="2">FWD</div></div>

  <div class="card" role="listitem">
    <div role="heading" aria-level="3" aria-required="true">DC Code *</div>
    <div role="listbox" aria-expanded="false" id="dcListbox">
      <span id="dcLabel">Choose</span>
      <div class="dropdown-menu" id="dcMenu">
        <div role="option" aria-selected="true" data-value="">Choose</div>
        {dc_html}
      </div>
    </div>
  </div>

  <div class="card" role="listitem">
    <div role="heading" aria-level="3" aria-required="true">Date *</div>
    <input type="date" id="dateInput" required>
  </div>

  <div class="card" role="listitem">
    <div role="heading" aria-level="3">AWB</div>
    <input type="text" id="awbInput" placeholder="Your answer">
  </div>

  <div class="card" role="listitem">
    <div role="heading" aria-level="3" aria-required="true">Faild reason *</div>
    <div role="radiogroup" id="reasonGroup">
      {reason_html}
    </div>
  </div>

  <div class="card" role="listitem" id="proofCard">
    <div role="heading" aria-level="3" aria-required="true">NDR Proof *</div>
    <div>Upload 1 supported file. Max 10 MB.</div>
    <input type="file" id="proofFileInput">
    <div id="proofChipArea"></div>
  </div>
  {('<div class="card" role="listitem"><div role="heading" aria-level="3">Unexpected Remarks *</div><input type="text"></div>' if mode == 'extra_question' else '')}

  <div style="max-width:640px;margin:0 auto;">
    <div role="button" tabindex="0" id="backBtn">Back</div>
    <div role="button" tabindex="0" id="submitBtn" style="background:#673ab7;color:#fff;">Submit</div>
  </div>

  <script>
    const mode = {json.dumps(mode)};
    const listbox = document.getElementById('dcListbox');
    const menu = document.getElementById('dcMenu');
    listbox.addEventListener('click', () => {{
      const open = menu.classList.toggle('open');
      listbox.setAttribute('aria-expanded', open ? 'true' : 'false');
    }});
    menu.querySelectorAll('[role="option"]').forEach(opt => {{
      opt.addEventListener('click', (e) => {{
        e.stopPropagation();
        menu.querySelectorAll('[role="option"]').forEach(o => o.setAttribute('aria-selected', 'false'));
        opt.setAttribute('aria-selected', 'true');
        document.getElementById('dcLabel').textContent = opt.textContent;
        menu.classList.remove('open');
        listbox.setAttribute('aria-expanded', 'false');
      }});
    }});

    document.querySelectorAll('#reasonGroup [role="radio"]').forEach(r => {{
      r.addEventListener('click', () => {{
        document.querySelectorAll('#reasonGroup [role="radio"]').forEach(o => o.setAttribute('aria-checked', 'false'));
        r.setAttribute('aria-checked', 'true');
      }});
    }});

    document.getElementById('proofFileInput').addEventListener('change', (e) => {{
      const f = e.target.files && e.target.files[0];
      const chipArea = document.getElementById('proofChipArea');
      if (!f) {{
        chipArea.innerHTML = '';
        return;
      }}
      if (mode === 'upload_fail') {{
        chipArea.innerHTML = '<div style="color:red;">Upload failed for ' + f.name + '</div>';
        return;
      }}
      const delay = mode === 'slow_upload' ? 800 : 50;
      setTimeout(() => {{
        chipArea.innerHTML = '<span data-filename="' + f.name + '">' + f.name + '</span> <button type="button" aria-label="Remove file">Remove</button>';
      }}, delay);
    }});

    document.getElementById('backBtn').addEventListener('click', () => {{
      window.location.href = '/forms/d/e/MOCK_DAILY_NDR/viewform?mode=' + encodeURIComponent(mode);
    }});

    document.getElementById('submitBtn').addEventListener('click', async () => {{
      const dc = document.getElementById('dcLabel').textContent;
      const dt = document.getElementById('dateInput').value;
      const awb = document.getElementById('awbInput').value;
      const reasonEl = document.querySelector('#reasonGroup [role="radio"][aria-checked="true"]');
      const reason = reasonEl ? reasonEl.getAttribute('data-value') : '';
      const f = document.getElementById('proofFileInput').files[0];
      await fetch('/forms/d/e/MOCK_DAILY_NDR/submit', {{
        method: 'POST',
        headers: {{ 'Content-Type': 'application/json' }},
        body: JSON.stringify({{
          dc_code: dc,
          date: dt,
          awb: awb,
          failed_reason: reason,
          proof_filename: f ? f.name : ''
        }})
      }});
      if (mode === 'missing_confirmation') {{
        window.location.href = '/forms/d/e/MOCK_DAILY_NDR/formResponse?broken=1';
      }} else {{
        window.location.href = '/forms/d/e/MOCK_DAILY_NDR/formResponse';
      }}
    }});
  </script>
</body>
</html>"""


def render_confirmation(broken: bool = False) -> str:
    if broken:
        return """<!DOCTYPE html>
<html><head><title>Error</title></head>
<body><div>Temporary server timeout.</div></body></html>"""
    return """<!DOCTYPE html>
<html>
<head><title>DAILY NDR VALIDATION - Google Forms</title></head>
<body data-canonical-form-id="mock:daily-ndr-validation" data-confirmation-page="true">
  <div role="heading" aria-level="1">DAILY NDR VALIDATION</div>
  <div>Your response has been recorded.</div>
  <a href="/forms/d/e/MOCK_DAILY_NDR/viewform">Submit another response</a>
</body>
</html>"""


class MockFormHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        return

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)
        mode = qs.get("mode", ["normal"])[0]

        if parsed.path.endswith("/submissions"):
            payload = json.dumps({"submissions": RECORDED_SUBMISSIONS}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(payload)
            return

        if parsed.path.endswith("/formResponse"):
            broken = qs.get("broken", ["0"])[0] == "1"
            html = render_confirmation(broken=broken)
        elif qs.get("step", ["1"])[0] == "2":
            html = render_step2(mode)
        else:
            html = render_step1(mode)

        body = html.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length > 0 else b"{}"
        data = json.loads(raw.decode("utf-8"))
        RECORDED_SUBMISSIONS.append(data)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok":true}')


def run_server(port: int = 0) -> ThreadingHTTPServer:
    server = ThreadingHTTPServer(("127.0.0.1", port), MockFormHandler)
    return server


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    srv = run_server(port)
    print(f"MOCK_FORM_READY http://127.0.0.1:{srv.server_address[1]}/forms/d/e/MOCK_DAILY_NDR/viewform", flush=True)
    srv.serve_forever()
