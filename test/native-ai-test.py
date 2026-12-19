import json, os, pathlib, socket, subprocess, tempfile, time, urllib.request, urllib.error

root = pathlib.Path(__file__).resolve().parent.parent
cli = r"""#!/usr/bin/env node
const input = require('node:readline').createInterface({ input: process.stdin });
input.on('line', line => {
  const r = JSON.parse(line);
  if (!['get_available_models', 'get_state'].includes(r.type)) return process.exit(2);
  const model = {provider:'local', id:'fixture'};
  console.log(JSON.stringify({type:'response', id:r.id, success:true, data:r.type === 'get_state' ? {model} : {models:[model]}}));
});
"""

with tempfile.TemporaryDirectory(prefix='daylight-native-ai-') as tmp:
    directory = pathlib.Path(tmp)
    home, data, bins = directory/'home', directory/'data', directory/'bin'
    for folder in [home, data, bins]:
        folder.mkdir()
    clients = {name: str(directory/name) for name in ('codex', 'qoder', 'pi')}
    (bins/'pi').write_text(cli)
    (bins/'pi').chmod(0o700)
    settings = data/'ai/settings.json'
    settings.parent.mkdir()
    legacy = json.dumps({'backend':'qoder', 'qoder':{'model':'retired'}, 'pi':{'model':'local/fixture', 'path':str(bins/'pi')}})
    settings.write_text(legacy)
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    base = f'http://127.0.0.1:{port}'
    env = {
        'PATH': str(bins) + os.pathsep + os.environ['PATH'], 'HOME': str(home), 'TMPDIR': tmp,
        'WORKBENCH_DATA_DIR': str(data), 'PORT': str(port), 'WORKBENCH_AGENTS_ROOT': str(directory/'agents'),
        'WORKBENCH_EXTENSION_CLIENT_ROOTS': json.dumps(clients), 'CODEX_HOME': clients['codex'],
        'QODER_CONFIG_DIR': clients['qoder'], 'PI_CODING_AGENT_DIR': clients['pi'],
    }
    process = subprocess.Popen([str(root/'dist/native/Daylight.app/Contents/MacOS/Daylight'), '--headless'],
                               env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

    def request(route, data=None, token=None):
        req = urllib.request.Request(base+route, data=json.dumps(data).encode() if data is not None else None,
                                     headers={'X-Workbench-Token': token} if token else {})
        try:
            with urllib.request.urlopen(req, timeout=60) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    try:
        for _ in range(100):
            try:
                status, state = request('/api/state')
                break
            except OSError:
                time.sleep(.1)
        else:
            raise RuntimeError('Native startup timed out')
        token = state['token']
        assert request('/api/ai/settings')[0] == 403
        status, result = request('/api/ai/settings', token=token)
        assert status == 200 and result['settings']['backend'] == 'pi'
        assert result['settings']['pi']['model'] == 'local/fixture' and 'qoder' not in result['settings']
        status, detected = request('/api/ai/backends', token=token)
        assert status == 200 and [item['id'] for item in detected['backends']] == ['pi']
        for retired in ('codex', 'qoder'):
            assert request('/api/ai/discover', {'backend':retired, 'path':str(bins/'pi')}, token)[0] == 400
            assert request('/api/ai/settings', {'backend':retired}, token)[0] == 400
            assert request('/api/ai/quick', {'backend':retired, 'text':'blocked'}, token)[0] == 400
        status, result = request('/api/ai/discover', {'backend':'pi', 'path':str(bins/'pi')}, token)
        assert status == 200 and [model['id'] for model in result['models']] == ['local/fixture'], result
        assert 'skills' not in result and settings.read_text() == legacy
        print('PASS: native Pi discovery with simulated CLI, retired backends rejected, old settings preserved')
        assert request('/api/ai/conversations', {}, token)[0] == 404
        assert request('/api/state')[1]['state']['tasks'] == []
        assert not (data/'ai/conversations').exists()
        assert not (data/'ai/workspaces').exists()
        print('PASS: AI auth, retired endpoint, no history or project workspace created')
    finally:
        children = subprocess.run(['pgrep', '-P', str(process.pid)], capture_output=True).stdout.split()
        process.terminate()
        process.wait(timeout=10)
        deadline = time.monotonic() + 10
        for pid in children:
            while True:
                try:
                    os.kill(int(pid), 0)
                except ProcessLookupError:
                    break
                if time.monotonic() >= deadline:
                    raise TimeoutError('native helper did not exit')
                time.sleep(.03)
