#!/usr/bin/env python3
"""Run only a feature-gated smoke bundle, never an installed user's app."""
import argparse, json, os, pathlib, secrets, subprocess, sys, tempfile, time, shutil, platform, struct, zlib
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import measure

parser=argparse.ArgumentParser()
parser.add_argument('bundle', type=pathlib.Path)
parser.add_argument('--artifacts', type=pathlib.Path, default=pathlib.Path('target/native-smoke'))
# After the journey, the launch is measured on a vault with this many generated notes (docs/PERFORMANCE.md).
parser.add_argument('--notes', type=int, default=200)
parser.add_argument('--launches', type=int, default=1)
args=parser.parse_args()
if args.notes < 0 or args.launches < 1: raise SystemExit('Use --notes 0 or more and --launches 1 or more')
bundle=args.bundle.resolve()
identifier=subprocess.check_output(['/usr/bin/plutil','-extract','CFBundleIdentifier','raw','-o','-',str(bundle/'Contents/Info.plist')],text=True).strip()
if identifier != 'dev.jona.mosaic.native-smoke': raise SystemExit('Refusing to launch a non-smoke bundle')
artifacts=args.artifacts.resolve(); artifacts.mkdir(parents=True,exist_ok=True)
# Never leave a stale successful phase report after a failed rerun.
for name in ['first.json','restart.json','first.png','restart.png','environment.json','measurements.json']:
    (artifacts/name).unlink(missing_ok=True)
for stale in artifacts.glob('measure-*'): stale.unlink()
# mkdtemp location is checked again in the native host; no HOME override or user vault access.
with tempfile.TemporaryDirectory(prefix='mosaic-native-smoke-') as tmp:
    root=pathlib.Path(tmp).resolve()
    (root/'.native-smoke-fixture').touch()
    for name in ['Vault','settings','cache']: (root/name).mkdir()
    def chunk(kind, data): return struct.pack('>I',len(data))+kind+data+struct.pack('>I',zlib.crc32(kind+data))
    (root/'Vault/pixel.png').write_bytes(b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',1,1,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(b'\x00\xff\xff\xff'))+chunk(b'IEND',b''))
    # Valid one-page PDF, including a byte-accurate xref table.
    objects=[b'<< /Type /Catalog /Pages 2 0 R >>',b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>',b'<< /Length 0 >>\nstream\n\nendstream']
    pdf=b'%PDF-1.4\n'; offsets=[0]
    for i,obj in enumerate(objects,1):
        offsets.append(len(pdf));pdf+=f'{i} 0 obj\n'.encode()+obj+b'\nendobj\n'
    xref=len(pdf);pdf+=b'xref\n0 5\n0000000000 65535 f \n'+b''.join(f'{x:010} 00000 n \n'.encode() for x in offsets[1:])+f'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode()
    (root/'Vault/fixture.pdf').write_bytes(pdf)
    # Half a second of silent 8-bit mono WAV at 8 kHz: the media viewer must load its details
    # through ranged asset requests (nativeSmoke.ts checks its duration).
    samples=4000
    (root/'Vault/chime.wav').write_bytes(b'RIFF'+struct.pack('<I',36+samples)+b'WAVEfmt '+struct.pack('<IHHIIHH',16,1,1,8000,8000,1,8)+b'data'+struct.pack('<I',samples)+b'\x80'*samples)
    env={**os.environ,'MOSAIC_SMOKE_ROOT':str(root),'MOSAIC_SETTINGS_DIR':str(root/'settings'),'MOSAIC_CACHE_DIR':str(root/'cache')}
    env.pop('MOSAIC_VAULT',None)
    exe=bundle/'Contents/MacOS/mosaic-app'
    metadata={'platform':platform.platform(),'machine':platform.machine(),'bundle':str(bundle),'identifier':identifier,'screenshots':{}}
    def launch(phase, label, deadline_seconds, extra_env=None, screenshot=False, measured=None):
        """Starts the bundle in `phase` and waits for its final report. `measured`, when given, runs
        while the app is still up and gets (process, report, spawn time in epoch ms)."""
        report=root/f'{phase}.json'
        # A report an earlier launch left behind must never be taken for this one: remove it, and
        # accept only a report that echoes this launch's nonce.
        report.unlink(missing_ok=True)
        nonce=secrets.token_hex(8)
        with (artifacts/f'{label}.log').open('wb') as log:
            spawned=time.time()*1000
            process=subprocess.Popen([str(exe)],env={**env,**(extra_env or {}),'MOSAIC_SMOKE_PHASE':phase,'MOSAIC_SMOKE_LAUNCH':nonce},stdout=log,stderr=subprocess.STDOUT)
            try:
                deadline=time.monotonic()+deadline_seconds
                result={}; seen={}
                while process.poll() is None and time.monotonic()<deadline:
                    if report.exists():
                        try: seen=json.loads(report.read_text())
                        except json.JSONDecodeError: pass
                        if measure.accept_report(seen,nonce): result=seen; break
                    time.sleep(.2)
                if report.exists(): shutil.copy2(report,artifacts/f'{label}.json')
                if 'ok' not in result: raise RuntimeError(f'{label}: native process exited or timed out; progress={seen}; see log')
                if screenshot:
                    # Capture only our process window, never the desktop or other applications.
                    try:
                        window=subprocess.check_output(['swift',str(pathlib.Path(__file__).with_name('window.swift')),str(process.pid)],text=True,stderr=subprocess.STDOUT,timeout=30).strip()
                        subprocess.run(['/usr/sbin/screencapture','-x','-l',window,str(artifacts/f'{label}.png')],check=True,timeout=15)
                        subprocess.check_output(['swift',str(pathlib.Path(__file__).with_name('image-check.swift')),str(artifacts/f'{label}.png')],stderr=subprocess.STDOUT,timeout=30)
                        metadata['screenshots'][label]='captured and nonblank'
                    except Exception as error:
                        detail=getattr(error,'output',None)
                        metadata['screenshots'][label]=str(error)+(f': {detail}' if detail else '')
                if not result.get('ok'): raise RuntimeError(f'{label}: {result}')
                return measured(process,result,spawned) if measured else result
            finally:
                process.terminate()
                try: process.wait(timeout=10)
                except subprocess.TimeoutExpired: process.kill();process.wait()
    def processes(): return subprocess.check_output(['/bin/ps','-axo','pid=,rss=,comm='],text=True)
    try:
        for phase in ['first','restart']: launch(phase,phase,120,screenshot=True)
        assert (root/'Vault/Smoke.md').read_text()=='# External MCP edit\n'
        # Measured launches: the vault the journey left, plus generated notes. One untimed launch
        # indexes them; each timed launch must then find them all indexed, or it is not a sample.
        notes=measure.generate_notes(root/'Vault',args.notes)
        def measure_env(warm_up): return {'MOSAIC_SMOKE_NOTES':str(notes),'MOSAIC_SMOKE_INDEX_WAIT_S':str(measure.index_wait_seconds(notes,warm_up))}
        launch('measure','measure-warmup',measure.index_wait_seconds(notes,True)+120,measure_env(True))
        samples=[]
        for index in range(args.launches):
            before=set(measure.webkit_helpers(processes()))
            def sample(process,result,spawned):
                helpers=measure.helper_memory(before,measure.webkit_helpers(processes()))
                return {**measure.launch_sample(spawned,result.get('timings')),
                        'app_rss_bytes':measure.resident_bytes(subprocess.check_output(['/bin/ps','-o','rss=','-p',str(process.pid)],text=True)),
                        'webkit_rss_bytes':helpers['bytes'],'webkit_processes':helpers['processes'],
                        'entries':result.get('entries'),'indexed_notes':result.get('indexedNotes')}
            samples.append(launch('measure',f'measure-{index}',120,measure_env(False),measured=sample))
        (artifacts/'measurements.json').write_text(json.dumps({
            'notes':notes,'launches':samples,
            'method':{'launch':'the bundle executable started directly, not through LaunchServices; time to the performance marks mosaic:ui-start and mosaic:tree-ready (ui/src/perfMarks.ts)',
                      'memory':'resident size from ps after the index holds every generated note and the window settled for 2 s',
                      'webkit':'WebKit helper processes that appeared since just before the launch (best effort: macOS starts them outside the app process tree)'},
        },indent=2)+'\n')
    finally: (artifacts/'environment.json').write_text(json.dumps(metadata,indent=2)+'\n')
print(f'Native smoke passed; evidence: {artifacts}')
