import sys
import struct
import json
import subprocess
import os
import re
import tempfile
import urllib.parse
import urllib.request

SUBTITLE_EXTS = ('vtt', 'srt')
# yt-dlp format selectors, e.g. "best", "bv*[height<=1080]+ba/b". No quotes, %, &, ^, | etc.
FORMAT_RE = re.compile(r'^[A-Za-z0-9_+\-/\[\]<>=*.,:?]+$')
FILENAME_UNSAFE_RE = r'[<>:"/\\|?*&^%!]'

def read_message():
    try:
        # Read the 4-byte message length prefix
        raw_length = sys.stdin.buffer.read(4)
        if not raw_length:
            return None
        # Unpack 32-bit unsigned integer (native byte order)
        message_length = struct.unpack('@I', raw_length)[0]
        # Read the JSON message string
        message_char = sys.stdin.buffer.read(message_length).decode('utf-8')
        return json.loads(message_char)
    except Exception as e:
        # We can't write random error logs to stdout because Chrome expects length-prefixed JSON.
        # So we write to stderr which Chrome will redirect to its extension dev console log.
        print(f"Error reading message: {e}", file=sys.stderr)
        return None

def send_message(message):
    try:
        # Encode JSON message as UTF-8
        encoded = json.dumps(message).encode('utf-8')
        # Write 4-byte length prefix followed by encoded message
        sys.stdout.buffer.write(struct.pack('@I', len(encoded)))
        sys.stdout.buffer.write(encoded)
        sys.stdout.buffer.flush()
    except Exception as e:
        print(f"Error sending message: {e}", file=sys.stderr)

def main():
    while True:
        msg = read_message()
        if msg is None:
            break
            
        action = msg.get('action')
        
        if action == 'ping':
            send_message({"success": True, "message": "pong"})
            
        elif action == 'download':
            url = msg.get('url')
            if not url:
                send_message({"success": False, "error": "No URL provided"})
                continue

            filename = msg.get('filename')
            output_dir = msg.get('output_dir')
            format_val = msg.get('format', 'best')
            
            # Sanitize filename to prevent batch injection
            if filename:
                filename = re.sub(FILENAME_UNSAFE_RE, '_', filename)

            if not format_val or not FORMAT_RE.match(str(format_val)):
                format_val = 'best'

            # 1. Fallback to default user Downloads directory
            if not output_dir:
                output_dir = os.path.join(os.path.expanduser('~'), 'Downloads')
            else:
                output_dir = os.path.expandvars(output_dir) # Support %USERPROFILE% etc.

            # Subtitle downloads (.vtt / .srt) are fetched directly: yt-dlp cannot handle bare
            # subtitle URLs. Decide from the explicit `kind` sent by the extension, or from the
            # URL *path* extension (never a substring of the query string).
            try:
                url_path = urllib.parse.urlparse(url).path
            except Exception:
                url_path = ''
            path_ext = os.path.splitext(url_path)[1].lstrip('.').lower()
            is_subtitle = msg.get('kind') == 'subtitle' or path_ext in SUBTITLE_EXTS
            if is_subtitle:
                try:
                    sub_ext = path_ext if path_ext in SUBTITLE_EXTS else msg.get('subtitle_ext')
                    if sub_ext not in SUBTITLE_EXTS:
                        sub_ext = 'vtt'

                    # Resolve output filename
                    if filename:
                        out_name = filename if filename.lower().endswith(f'.{sub_ext}') else f"{filename}.{sub_ext}"
                    else:
                        out_name = urllib.parse.unquote(url_path.rsplit('/', 1)[-1])
                        out_name = re.sub(FILENAME_UNSAFE_RE, '_', out_name).strip(' .')
                        if not out_name.lower().endswith(f'.{sub_ext}'):
                            out_name = f"subtitle.{sub_ext}"

                    output_file = os.path.join(output_dir, out_name)
                    
                    # Setup request with browser headers
                    req = urllib.request.Request(url)
                    headers = msg.get('headers', {})
                    referer = headers.get('referer')
                    user_agent = headers.get('userAgent')
                    cookie = headers.get('cookie')
                    origin = headers.get('origin')
                    
                    if user_agent:
                        req.add_header('User-Agent', user_agent)
                    if referer:
                        req.add_header('Referer', referer)
                    if cookie:
                        req.add_header('Cookie', cookie)
                    if origin:
                        req.add_header('Origin', origin)
                        
                    # Default (verified) TLS context: cookies must never go to an unverified host.
                    # Read fully before opening the output file so a failed request leaves no empty file.
                    with urllib.request.urlopen(req, timeout=30) as response:
                        data = response.read()
                    with open(output_file, 'wb') as out_file:
                        out_file.write(data)
                        
                    send_message({"success": True, "message": f"Subtitle saved to {output_file}"})
                except Exception as e:
                    send_message({"success": False, "error": f"Failed to download subtitle: {str(e)}"})
                continue
            
            # 2. Build the output template (yt-dlp expects %(title)s.%(ext)s to auto-name streams)
            if filename:
                output_template = os.path.join(output_dir, f"{filename}.%(ext)s")
            else:
                output_template = os.path.join(output_dir, "%(title)s.%(ext)s")
                
            # 3. Resolve yt-dlp path (Check config.json first, then local folder, then global PATH)
            script_dir = os.path.dirname(os.path.abspath(__file__))
            config_path = os.path.join(script_dir, 'config.json')
            ytdlp_path = 'yt-dlp' # Default fallback
            
            if os.path.exists(config_path):
                try:
                    with open(config_path, 'r') as cf:
                        config = json.load(cf)
                        path_override = config.get('yt_dlp_path')
                        if path_override:
                            ytdlp_path = path_override
                except Exception as e:
                    print(f"Error reading config.json: {e}", file=sys.stderr)
            
            if ytdlp_path == 'yt-dlp':
                local_ytdlp = os.path.join(script_dir, 'yt-dlp.exe')
                if os.path.exists(local_ytdlp):
                    ytdlp_path = local_ytdlp
                
            try:
                
                # 4. Extract headers and build yt-dlp arguments
                download_args = []
                
                # Prepend Cloudflare impersonator args by default
                download_args.append('--extractor-args "generic:impersonate"')
                download_args.append('--impersonate chrome')
                
                # Extract headers
                headers = msg.get('headers', {})
                referer = headers.get('referer')
                user_agent = headers.get('userAgent')
                cookie = headers.get('cookie')
                origin = headers.get('origin')
                
                if referer:
                    # Escape percent signs for Batch files
                    referer_esc = referer.replace('%', '%%')
                    download_args.append(f'--referer "{referer_esc}"')
                if user_agent:
                    user_agent_esc = user_agent.replace('%', '%%')
                    download_args.append(f'--user-agent "{user_agent_esc}"')
                if cookie:
                    # Escape percent signs and double quotes for Batch files
                    cookie_esc = cookie.replace('%', '%%').replace('"', '""')
                    download_args.append(f'--add-header "Cookie:{cookie_esc}"')
                if origin:
                    # Escape percent signs for Batch files
                    origin_esc = origin.replace('%', '%%')
                    download_args.append(f'--add-header "Origin:{origin_esc}"')
                
                # Only pass format if it is not "best" (prevents "-f best" warning and enables merger)
                if format_val and format_val != 'best':
                    download_args.append(f'-f "{format_val}"')
                
                # Escape percent signs in output template and url for Batch files
                output_template_esc = output_template.replace('%', '%%')
                url_esc = url.replace('%', '%%')
                
                download_args.append(f'-o "{output_template_esc}"')
                download_args.append(f'"{url_esc}"')
                
                download_cmd_str = ' '.join(download_args)
                
                # 5. Create a temporary batch file to avoid CMD quoting/escaping issues
                fd, temp_bat_path = tempfile.mkstemp(suffix='.bat', prefix='ytdlp_')
                with os.fdopen(fd, 'w', encoding='utf-8') as f:
                    f.write('@echo off\n')
                    f.write('chcp 65001 >nul\n') # Enable UTF-8 in CMD
                    f.write('echo ====================================================\n')
                    f.write('echo             yt-dlp Stream Recorder\n')
                    f.write('echo ====================================================\n')
                    f.write('echo Checking for updates...\n')
                    f.write(f'"{ytdlp_path}" -U\n')
                    f.write('echo.\n')
                    f.write('echo Starting download...\n')
                    f.write(f'"{ytdlp_path}" {download_cmd_str}\n')
                    f.write('(goto) 2>nul & del "%~f0"\n') # Silent self-delete
                
                # Launch the batch file in a new console
                cmd_str = f'cmd.exe /c start "yt-dlp Stream Recorder" cmd.exe /k "{temp_bat_path}"'
                subprocess.Popen(cmd_str, creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
                
                send_message({"success": True})
            except Exception as e:
                send_message({"success": False, "error": f"Failed to launch yt-dlp: {str(e)}"})

if __name__ == '__main__':
    main()
