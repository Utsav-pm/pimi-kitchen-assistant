"""Fetch only public URLs supplied in the approved export; save evidence privately."""
import argparse
import json
import pathlib
import re
import subprocess
import os

parser = argparse.ArgumentParser()
parser.add_argument('mode', choices=['fetch', 'audio', 'sheets'])
parser.add_argument('--work', type=pathlib.Path, required=True)
parser.add_argument('--model', type=pathlib.Path)
args = parser.parse_args()
os.umask(0o077)
work = args.work
directory = work / 'videos'
directory.mkdir(exist_ok=True)

def save(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n')

if args.mode == 'fetch':
    links = json.loads((work / 'links.json').read_text())
    outcomes = []
    for link in links:
        url = link['url'].split('?')[0]
        ref = url.rstrip('/').split('/')[-1]
        if not re.fullmatch(r'[A-Za-z0-9_-]+', ref):
            raise ValueError('Unexpected public URL reference')
        log_path = directory / (ref + '.fetch.log')
        with log_path.open('w') as log:
            run = subprocess.run([str(work / 'tools/bin/yt-dlp'), '--js-runtimes', 'node', '--no-playlist', '--socket-timeout', '20', '--retries', '0', '--write-info-json', '--format', 'bv*[height<=480]+ba/b[height<=480]/b', '--merge-output-format', 'mp4', '--output', str(directory / '%(id)s.%(ext)s'), url], stdout=log, stderr=log, timeout=120)
        metadata = list(directory.glob(ref + '.info.json'))
        # Instagram may use its numerical media ID instead of the shortcode.
        if not metadata:
            metadata = [p for p in directory.glob('*.info.json') if json.loads(p.read_text()).get('original_url', '').rstrip('/') == url.rstrip('/')]
        row = {**link, 'url': url, 'reference': ref, 'downloaded': run.returncode == 0}
        if metadata:
            info = json.loads(metadata[0].read_text())
            row.update({'id': info['id'], 'title': info.get('title'), 'description': info.get('description'), 'duration': info.get('duration'), 'uploader': info.get('uploader'), 'metadata': metadata[0].name})
            video = directory / (str(info['id']) + '.mp4')
            row['video'] = video.name if video.exists() else None
            if video.exists():
                wav = directory / (str(info['id']) + '.wav')
                if not wav.exists():
                    subprocess.run(['ffmpeg', '-v', 'error', '-i', str(video), '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', str(wav)], capture_output=True, check=True)
        if run.returncode:
            row['failure'] = 'Public retrieval failed; see private fetch log. No authenticated access attempted.'
        outcomes.append(row)
        save(directory / 'coverage.json', outcomes)
        print(json.dumps({'linksProcessed': len(outcomes), 'downloaded': row['downloaded']}), flush=True)

if args.mode == 'audio':
    if not args.model:
        parser.error('--model required')
    for wav in directory.glob('*.wav'):
        output = wav.with_suffix('')
        if pathlib.Path(str(output) + '.json').exists():
            continue
        with pathlib.Path(str(output) + '.transcribe.log').open('w') as log:
            run = subprocess.run(['whisper-cli', '-m', str(args.model), '-l', 'auto', '-t', '6', '-bs', '1', '-bo', '1', '-nf', '-oj', '-otxt', '-of', str(output), '-f', str(wav)], stdout=log, stderr=log)
        print(json.dumps({'reference': wav.stem, 'transcribed': run.returncode == 0}), flush=True)

if args.mode == 'sheets':
    from PIL import Image, ImageDraw
    for video in directory.glob('*.mp4'):
        frames = directory / (video.stem + '-frames')
        frames.mkdir(exist_ok=True)
        subprocess.run(['ffmpeg', '-v', 'error', '-i', str(video), '-vf', 'fps=1,scale=216:-1', '-y', str(frames / '%04d.jpg')], capture_output=True, check=True)
        images = sorted(frames.glob('*.jpg'))
        for start in range(0, len(images), 25):
            chunk = images[start:start+25]
            sheet = Image.new('RGB', (1080, ((len(chunk)+4)//5)*410), 'white')
            draw = ImageDraw.Draw(sheet)
            for index, path in enumerate(chunk):
                image = Image.open(path)
                image.thumbnail((216,384))
                x,y=(index%5)*216,(index//5)*410
                sheet.paste(image,(x,y))
                draw.text((x+4,y+386), f'{start+index}s',fill='black')
            sheet.save(directory / f'{video.stem}-sheet-{start//25+1:02}.jpg', quality=90)
    report=[]
    for row in json.loads((directory / 'coverage.json').read_text()):
        report.append(f"## {row['reference']} | {row['message']}\n{row['url']}\nTitle: {row.get('title','UNAVAILABLE')}\nDescription:\n{row.get('description','UNAVAILABLE')}")
        transcript=directory / (str(row.get('id',row['reference']))+'.txt')
        alternate=directory / (str(row.get('id',row['reference']))+'.mlx.json')
        text=json.loads(alternate.read_text())['text'] if alternate.exists() and json.loads(alternate.read_text()).get('reviewAccepted') is True else transcript.read_text(errors='replace') if transcript.exists() else 'PENDING / UNAVAILABLE'
        report.append('LOCAL MACHINE TRANSCRIPT:\n'+text)
    (directory / 'review.md').write_text('\n\n'.join(report))
    print(json.dumps({'sheetsCreated': len(list(directory.glob('*-sheet-*.jpg')))}))
