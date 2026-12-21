"""Second local transcription pass, retaining the original draft for comparison."""
import argparse
import json
import os
import pathlib

parser=argparse.ArgumentParser()
parser.add_argument('--work',type=pathlib.Path,required=True)
parser.add_argument('--limit',type=int)
args=parser.parse_args()
os.umask(0o077)
os.environ['HF_HOME']=str(args.work/'model-cache')
os.environ['HF_HUB_DISABLE_TELEMETRY']='1'
import mlx_whisper

files=sorted((args.work/'audio').glob('*.wav'))+sorted((args.work/'videos').glob('*.wav'))
progress=[]
for wav in files[:args.limit] if args.limit else files:
    output=wav.with_suffix('.mlx.json')
    if not output.exists():
        result=mlx_whisper.transcribe(str(wav),path_or_hf_repo='mlx-community/whisper-large-v3-turbo',language='hi' if wav.parent.name=='audio' else None,temperature=0,condition_on_previous_text=False,verbose=None)
        output.write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n')
    else:
        result=json.loads(output.read_text())
    progress.append({'file':str(wav.relative_to(args.work)),'characters':len(result.get('text','')),'status':'transcribed'})
    (args.work/'mlx-progress.json').write_text(json.dumps(progress,indent=2)+'\n')
    print(json.dumps({'done':len(progress),'characters':len(result.get('text',''))}),flush=True)
