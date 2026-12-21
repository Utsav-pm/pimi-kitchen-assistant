"""Private, resumable source preparation for the approved cook-chat review.

No source contents are printed, no provider is called, and no live data is changed.
"""
import argparse
import collections
import hashlib
import json
import pathlib
import re
import subprocess
import zipfile
import os

parser = argparse.ArgumentParser()
parser.add_argument('mode', choices=['prepare', 'transcribe', 'assemble'])
parser.add_argument('--archive', type=pathlib.Path)
parser.add_argument('--work', type=pathlib.Path, required=True)
parser.add_argument('--model', type=pathlib.Path)
args = parser.parse_args()
os.umask(0o077)
work = args.work
work.mkdir(parents=True, exist_ok=True)

def save(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n')

def digest(data):
    return hashlib.sha256(data).hexdigest()

if args.mode == 'prepare':
    if not args.archive:
        parser.error('--archive required')
    source = work / 'source'
    audio = work / 'audio'
    source.mkdir(exist_ok=True)
    audio.mkdir(exist_ok=True)
    manifest = []
    with zipfile.ZipFile(args.archive) as archive:
        for item in archive.infolist():
            path = pathlib.PurePosixPath(item.filename)
            if item.is_dir() or item.filename.startswith('__MACOSX/'):
                continue
            if path.is_absolute() or '..' in path.parts or len(path.parts) != 1:
                raise ValueError('Unexpected archive path')
            content = archive.read(item)
            target = source / path.name
            if target.exists() and digest(target.read_bytes()) != digest(content):
                raise ValueError('Existing source differs')
            if not target.exists():
                target.write_bytes(content)
            row = {'file': path.name, 'sha256': digest(content), 'bytes': len(content), 'type': path.suffix}
            if path.suffix == '.opus':
                probe = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'json', str(target)], capture_output=True, check=True)
                row['seconds'] = float(json.loads(probe.stdout)['format']['duration'])
                wav = audio / (path.stem + '.wav')
                if not wav.exists():
                    subprocess.run(['ffmpeg', '-v', 'error', '-i', str(target), '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', str(wav)], capture_output=True, check=True)
                row['wav'] = str(wav.relative_to(work))
            manifest.append(row)
    text = (source / '_chat.txt').read_text(encoding='utf-8-sig')
    pattern = re.compile(r'^\[([^\]]+)\] (.*?): (.*)$')
    messages = []
    for line_number, line in enumerate(text.splitlines(), 1):
        line = line.lstrip('\u200e')
        match = pattern.match(line)
        if match:
            messages.append({'id': f'M{len(messages)+1:04}', 'line': line_number, 'timestamp': match[1], 'speaker': match[2], 'text': match[3]})
        elif messages:
            messages[-1]['text'] += '\n' + line
    for message in messages:
        message['attachments'] = [row['file'] for row in manifest if row['type'] != '.txt' and row['file'] in message['text']]
        message['urls'] = re.findall(r'https?://[^\s<>\u200e]+', message['text'])
    save(work / 'manifest.json', {'archiveSha256': digest(args.archive.read_bytes()), 'files': manifest})
    save(work / 'messages.json', messages)
    save(work / 'links.json', [{'message': m['id'], 'url': url} for m in messages for url in m['urls']])
    linked = {name for m in messages for name in m['attachments']}
    summary = {'files': len(manifest), 'messages': len(messages), 'lines': len(text.splitlines()), 'audioSeconds': sum(r.get('seconds', 0) for r in manifest), 'links': sum(len(m['urls']) for m in messages), 'unlinkedMedia': [r['file'] for r in manifest if r['type'] != '.txt' and r['file'] not in linked]}
    save(work / 'preparation.json', summary)
    print(json.dumps(summary))

if args.mode == 'transcribe':
    if not args.model or not args.model.is_file():
        parser.error('Existing --model required')
    rows = json.loads((work / 'manifest.json').read_text())['files']
    progress = []
    for row in rows:
        if 'wav' not in row:
            continue
        wav = work / row['wav']
        output = wav.with_suffix('')
        result_path = pathlib.Path(str(output) + '.json')
        if not result_path.exists():
            with pathlib.Path(str(output) + '.log').open('w') as log:
                result = subprocess.run(['whisper-cli', '-m', str(args.model), '-l', 'hi', '-t', '6', '-bs', '1', '-bo', '1', '-nf', '-oj', '-otxt', '-of', str(output), '-f', str(wav)], stdout=log, stderr=log)
            status = 'transcribed' if result.returncode == 0 and result_path.exists() else 'failed'
        else:
            status = 'transcribed'
        progress.append({'file': row['file'], 'status': status})
        save(work / 'transcription-progress.json', progress)
        print(json.dumps({'done': len(progress), 'status': status}), flush=True)

if args.mode == 'assemble':
    messages = json.loads((work / 'messages.json').read_text())
    lines = []
    roles = {}
    for message in messages:
        roles.setdefault(message['speaker'], f'S{len(roles)+1}')
        lines.append(f"## {message['id']} | {message['timestamp']} | {roles[message['speaker']]} | source line {message['line']}")
        lines.append(message['text'])
        for name in message['attachments']:
            path = work / 'audio' / (pathlib.Path(name).stem + '.json')
            if pathlib.Path(name).suffix == '.opus':
                alternate = work / 'audio' / (pathlib.Path(name).stem + '.mlx.json')
                if alternate.exists() and json.loads(alternate.read_text()).get('reviewAccepted') is True:
                    lines.append('LOCAL MLX TRANSCRIPT (uncertainty retained): ' + json.loads(alternate.read_text())['text'])
                elif path.exists():
                    segments = json.loads(path.read_text(errors='replace')).get('transcription', [])
                    lines.append('LOCAL MACHINE TRANSCRIPT (uncertainty retained): ' + ' '.join(s['text'].strip() for s in segments))
                else:
                    lines.append('AUDIO TRANSCRIPTION PENDING')
        lines.append('')
    (work / 'chronology.md').write_text('\n'.join(lines))
    print(json.dumps({'chronologyMessages': len(messages), 'speakerCount': len(roles)}))
