import json
import os
import pathlib
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import uuid

root = pathlib.Path(__file__).resolve().parent.parent
binary = pathlib.Path(os.environ.get('DAYLIGHT_TEST_APP', str(root / 'dist/native/Daylight.app'))) / 'Contents/MacOS/Daylight'


def run(command):
    with tempfile.TemporaryDirectory(prefix='daylight-extension-contract-') as temporary:
        directory = pathlib.Path(temporary).resolve()
        agents = directory / 'agents'
        bin_dir = directory / 'bin'
        bin_dir.mkdir()
        for name in ['codex', 'qodercli', 'pi', 'contract-cli']:
            command_file = bin_dir / name
            command_file.write_text('#!/bin/sh\nexit 91\n')
            command_file.chmod(0o700)
        clients = {name: str(directory / name) for name in ['codex', 'qoder', 'pi']}
        data = directory / 'data'; data.mkdir(); (data / 'agent-token').write_text('a' * 64)
        (data / 'qoder').mkdir(); (data / 'qoder/runtime.json').write_text(json.dumps({'nodePath': shutil.which('node')}))
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); port = sock.getsockname()[1]
        base = f'http://127.0.0.1:{port}'
        environment = {**os.environ, 'HOME': str(directory), 'PATH': os.pathsep.join([str(bin_dir), '/usr/bin', '/bin']),
                       'PORT': str(port), 'WORKBENCH_DATA_DIR': str(data), 'WORKBENCH_AGENTS_ROOT': str(agents), 'WORKBENCH_EXTENSION_CLIENT_ROOTS': json.dumps(clients)}
        process = subprocess.Popen(command, cwd=root, env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        token = None

        def request(route, body=None, auth='agent', origin=True, method=None):
            headers = {'Authorization': 'Bearer ' + 'a' * 64} if auth == 'agent' else {'X-Workbench-Token': token} if auth == 'web' else {}
            if origin: headers['Origin'] = base
            req = urllib.request.Request(base + route, data=json.dumps(body).encode() if body is not None else None, method=method, headers=headers)
            try: response = urllib.request.urlopen(req, timeout=30)
            except urllib.error.HTTPError as error: response = error
            with response:
                return response.code, json.load(response) if 'application/json' in response.headers.get('Content-Type', '') else response.read()

        def apply(action, request_id=None):
            code, plan = request('/api/v1/extensions/prepare', {'action': action})
            assert code == 200, (code, plan)
            body = {'requestId': request_id or str(uuid.uuid4()), 'expectedVersion': plan['expectedVersion'], 'planId': plan['planId'], 'action': plan['normalizedAction']}
            code, value = request('/api/extensions/actions', body, auth='web')
            assert code == 200, (code, value)
            assert request('/api/v1/extensions/actions', body)[1] == value
            return value, body

        try:
            for _ in range(200):
                if process.poll() is not None: raise AssertionError(process.stderr.read().decode())
                try:
                    code, initial = request('/api/state', auth='none'); token = initial['token']; break
                except OSError: time.sleep(.05)
            assert token
            assert request('/api/extensions/state', auth='none')[0] == 403
            assert request('/api/v1/extensions/unknown', auth='none')[0] == 401
            assert request('/api/v1/extensions/unknown')[0] == 404
            assert request('/api/extensions/prepare', {'action': {}}, auth='web', origin=False)[0] == 403
            assert request('/api/extensions/state', {}, auth='web')[0] == 404
            code, state = request('/api/v1/extensions/state'); assert code == 200, state
            assert state['skills'] == [] and not agents.exists() and not (data / 'ai').exists()
            assert next(client for client in state['clients'] if client['id'] == 'codex')['root'] == clients['codex']
            assert request('/api/v1/capabilities')[1]['extensions']['clients'] == ['codex', 'qoder', 'pi', 'grok', 'claude', 'hermes']
            assert not any(client.get('selected') for client in state['clients'])
            assert {item['id']: item['executable'] for item in state['clients']} == {
                'codex': str(bin_dir / 'codex'), 'qoder': str(bin_dir / 'qodercli'), 'pi': str(bin_dir / 'pi')}
            for client_id in ['codex', 'qoder', 'pi']:
                apply({'type': 'client.select', 'clientId': client_id, 'selected': True})
            for asset in ['page.js', 'client.js', 'controller.js', 'review.js', 'extensions.css']:
                assert request('/extensions/' + asset, auth='none')[0] == 200
            content = '---\nname: contract-skill\ndescription: 合同测试\n---\nFixture'
            result, original = apply({'type': 'skill.create', 'directory': 'contract-skill', 'content': content})
            skill_id = result['changedIds'][0]
            assert (agents / 'skills/contract-skill/SKILL.md').read_text() == content
            assert request('/api/v1/extensions/objects/' + skill_id)[1]['content'] == content
            assert not pathlib.Path(clients['codex']).exists() and not pathlib.Path(clients['pi']).exists()
            apply({'type': 'binding.connect', 'id': skill_id, 'clientId': 'codex'})
            assert (pathlib.Path(clients['codex']) / 'skills/contract-skill').resolve() == agents / 'skills/contract-skill'
            apply({'type': 'binding.connect', 'id': skill_id, 'clientId': 'pi'})
            assert (pathlib.Path(clients['pi']) / 'agent/skills/contract-skill').resolve() == agents / 'skills/contract-skill'
            executable = bin_dir / 'contract-cli'
            custom = {'id': 'client_contract', 'name': '本地 CLI', 'command': str(executable), 'root': str(directory / '.custom'), 'skillsDirectory': 'skills', 'mcpFormat': 'json'}
            executable.chmod(0o600)
            code, invalid = request('/api/v1/extensions/prepare', {'action': {'type': 'client.save', 'client': custom}})
            assert code == 400 and invalid['code'] == 'EXTENSIONS_COMMAND_NOT_FOUND'
            executable.chmod(0o700)
            registered, _ = apply({'type': 'client.save', 'client': custom})
            assert request('/api/v1/extensions/objects/' + custom['id'])[1]['installed']
            apply({'type': 'binding.connect', 'id': skill_id, 'clientId': custom['id']})
            custom_link = directory / '.custom/skills/contract-skill'
            assert custom_link.resolve() == agents / 'skills/contract-skill'
            registration = agents / 'daylight/clients.json'
            original_registration = registration.read_bytes()
            executable.chmod(0o600)
            unavailable = request('/api/v1/extensions/refresh', {})[1]
            assert all(item['id'] != custom['id'] for item in unavailable['clients'])
            assert all(item['clientId'] != custom['id'] for item in unavailable['skills'][0]['bindings'])
            assert request('/api/v1/extensions/objects/' + custom['id'])[0] == 404
            assert request('/api/v1/extensions/prepare', {'action': {'type': 'mcp.generate', 'clientId': custom['id']}})[0] == 404
            assert registration.read_bytes() == original_registration and custom_link.is_symlink()
            executable.chmod(0o700)
            reinstalled = request('/api/v1/extensions/refresh', {})[1]
            assert next(item for item in reinstalled['clients'] if item['id'] == custom['id'])['selected']
            assert next(item for item in reinstalled['skills'][0]['bindings'] if item['clientId'] == custom['id'])['state'] == 'managed'
            assert request('/api/v1/extensions/prepare', {'action': {'type': 'client.remove', 'clientId': custom['id']}})[1]['conflicts']
            assert request('/api/v1/extensions/prepare', {'action': {'type': 'operation.restore', 'operationId': registered['operationId']}})[1]['conflicts']
            apply({'type': 'binding.disconnect', 'id': skill_id, 'clientId': custom['id']})
            removed_client, _ = apply({'type': 'client.remove', 'clientId': custom['id']})
            assert request('/api/v1/extensions/objects/' + custom['id'])[0] == 404
            apply({'type': 'operation.restore', 'operationId': removed_client['operationId']})
            assert request('/api/v1/extensions/objects/' + custom['id'])[1]['custom']
            apply({'type': 'binding.connect', 'id': skill_id, 'clientId': 'qoder'})
            link = pathlib.Path(clients['qoder']) / 'skills/contract-skill'
            assert link.is_symlink() and link.resolve() == agents / 'skills/contract-skill'
            apply({'type': 'binding.disconnect', 'id': skill_id, 'clientId': 'qoder'})
            relative = os.path.relpath(agents / 'skills/contract-skill', link.parent)
            link.symlink_to(relative)
            assert request('/api/v1/extensions/prepare', {'action': {'type': 'binding.disconnect', 'id': skill_id, 'clientId': 'qoder'}})[1]['conflicts']
            removed, _ = apply({'type': 'binding.disconnect', 'id': skill_id, 'clientId': 'qoder', 'includeExisting': True})
            assert not link.is_symlink() and (agents / 'skills/contract-skill/SKILL.md').read_text() == content
            apply({'type': 'operation.restore', 'operationId': removed['operationId']})
            assert os.readlink(link) == relative
            apply({'type': 'binding.adopt', 'id': skill_id, 'clientId': 'qoder'})
            archived, _ = apply({'type': 'skill.archive', 'id': skill_id})
            assert not link.is_symlink() and request('/api/v1/extensions/state')[1]['skills'] == []
            apply({'type': 'operation.restore', 'operationId': archived['operationId']})
            assert link.is_symlink()
            server = {'id': 'local-fixture', 'name': '本地 MCP', 'transport': 'stdio', 'command': shutil.which('node'), 'args': [str(root / 'fixtures/extensions/mcp-server.mjs'), str(directory / 'mcp-log')], 'envRefs': {}}
            apply({'type': 'mcp.save', 'server': server})
            apply({'type': 'mcp.generate', 'clientId': 'codex'})
            assert (agents / 'mcp/generated/codex/servers.toml').exists()
            assert not (pathlib.Path(clients['codex']) / 'config.toml').exists()
            native_file = pathlib.Path(clients['codex']) / 'config.toml'
            original_native = '# preserve comment\nmodel = "private-model"\n[mcp_servers.native]\ncommand = "node"\nargs = []\n[mcp_servers.native.env]\nSECRET = "private-value"\n'
            native_file.write_text(original_native)
            native_state = request('/api/v1/extensions/refresh', {})[1]
            native_server = next(item for item in native_state['servers'] if item.get('clientId') == 'codex')
            assert 'private-value' not in json.dumps(native_state)
            action = {'type': 'mcp.save', 'clientId': 'codex', 'server': {'id': 'native', 'name': 'native', 'transport': 'stdio', 'command': 'node', 'args': ['new.mjs'], 'enabled': True, 'envRefs': {}}}
            plan = request('/api/v1/extensions/prepare', {'action': action})[1]
            assert 'private-value' not in json.dumps(plan) and 'before' not in plan['files'][0]
            native_changed, _ = apply(action)
            assert '# preserve comment' in native_file.read_text() and 'private-value' in native_file.read_text()
            toggled, _ = apply({'type': 'mcp.toggle', 'id': native_server['id'], 'enabled': False})
            assert not next(item for item in request('/api/v1/extensions/state')[1]['servers'] if item['id'] == native_server['id'])['enabled']
            apply({'type': 'operation.restore', 'operationId': toggled['operationId']})
            apply({'type': 'operation.restore', 'operationId': native_changed['operationId']})
            assert native_file.read_text() == original_native
            deselected, _ = apply({'type': 'client.select', 'clientId': 'codex', 'selected': False})
            disconnected_state = request('/api/v1/extensions/state')[1]
            assert not any(item.get('clientId') == 'codex' for item in disconnected_state['servers'])
            assert native_file.read_text() == original_native
            assert (pathlib.Path(clients['codex']) / 'skills/contract-skill').is_symlink()
            assert request('/api/v1/extensions/prepare', {'action': action})[0] == 409
            apply({'type': 'operation.restore', 'operationId': deselected['operationId']})
            assert next(item for item in request('/api/v1/extensions/state')[1]['clients'] if item['id'] == 'codex')['selected']
            detected, _ = apply({'type': 'mcp.probe', 'id': server['id']})
            for _ in range(200):
                code, probe = request('/api/v1/extensions/probes/' + detected['probeId'])
                assert code == 200, (code, probe)
                if probe.get('finishedAt'): break
                time.sleep(.05)
            assert probe['status'] == 'succeeded' and probe['toolCount'] == 2, probe
            assert (directory / 'mcp-log').read_text() == 'tools/list\ntools/list\n'
            assert request('/api/state', auth='none')[1]['version'] == 0
            assert request('/api/v1/focus/state')[0] == 404
            assert not (data / 'ai').exists(), 'extension browse/probe initialized AIStore'
            print('PASS: extension auth, lazy helper, packaged assets, primary directories, Skill links/existing-link removal/restore, MCP generation and real probe', command[0])
            return {'clients': [client['id'] for client in state['clients']], 'skillId': skill_id, 'probeTools': probe['toolCount']}
        finally:
            process.terminate(); process.wait(timeout=10); process.stderr.close()


assert run([shutil.which('node'), str(root / 'server.mjs')]) == run([str(binary), '--headless'])
print('PASS: identical Node/native extension contract')
