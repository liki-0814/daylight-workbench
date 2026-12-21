#!/usr/bin/env python3
"""Local Daylight API client; credentials never enter stdout or CLI arguments."""
import argparse
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def read_json(filename):
    return json.load(sys.stdin) if filename == '-' else json.loads(Path(filename).expanduser().read_text())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url')
    parser.add_argument('--data-dir')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('capabilities')
    commands.add_parser('proxy-state', help='读取代理来源与配置版本')
    proxy_quota = commands.add_parser('proxy-quota', help='读取已登录来源的账户额度')
    proxy_quota.add_argument('--source', required=True, help='来源 ID，如 qoder-cn、workbuddy 或 custom:<来源 ID>')
    for name in ['proxy-discover', 'proxy-login-state']:
        command = commands.add_parser(name)
        command.add_argument('--source', required=True)
    proxy_test = commands.add_parser('proxy-test', help='检查来源或本地代理的模型目录，不发送推理请求')
    proxy_test.add_argument('--source')
    proxy_requests = commands.add_parser('proxy-requests', help='读取最近的代理请求记录')
    proxy_requests.add_argument('--limit', type=int, default=20)
    proxy_read = commands.add_parser('proxy-read', help='读取代理资源')
    proxy_read.add_argument('--resource', required=True)
    proxy_read.add_argument('--options-file', help='JSON 对象文件，- 表示标准输入')
    proxy_read.set_defaults(api=None, refresh=False)
    pi_state = commands.add_parser('pi-state', help='读取 Pi 模型、同步状态与写入版本')
    pi_state.set_defaults(resource='pi.state', options_file=None)
    pi_state.add_argument('--api')
    pi_state.add_argument('--refresh', action='store_true')
    pi_prepare = commands.add_parser('pi-prepare', help='预览 Pi 模型同步')
    pi_prepare.set_defaults(resource='pi.prepare', refresh=False)
    pi_prepare.add_argument('--api')
    pi_prepare.add_argument('--file', dest='options_file', help='Pi 选项 JSON 对象文件，- 表示标准输入')
    proxy_prepare = commands.add_parser('proxy-prepare', help='预览代理操作')
    proxy_prepare.add_argument('--file', required=True)
    proxy_apply = commands.add_parser('proxy-apply', help='执行已审阅的代理操作')
    proxy_apply.add_argument('--file', required=True)
    proxy_apply.add_argument('--expected-version', required=True)
    proxy_apply.add_argument('--request-id', required=True)
    commands.add_parser('extensions-state', help='只读 ~/.agents 扩展来源与接入事实')
    commands.add_parser('extensions-refresh', help='重新扫描扩展清单')
    commands.add_parser('extensions-diagnostics', help='静态检查，不启动 MCP')
    probe_start = commands.add_parser('extension-probe-start', help='启动已授权的共享 MCP 检测')
    probe_start.add_argument('--id', required=True, help='共享 MCP ID')
    probe_start.add_argument('--expected-version', required=True)
    for name in ['extension-probe-get', 'extension-probe-cancel']:
        command = commands.add_parser(name)
        command.add_argument('--id', required=True, help='检测记录 ID')
    extension_detail = commands.add_parser('extension-detail')
    extension_detail.add_argument('--id', required=True)
    extension_detail.add_argument('--file')
    extension_operation = commands.add_parser('extension-operation', help='读取原请求的持久回执')
    extension_operation.add_argument('--id', required=True)
    extension_prepare = commands.add_parser('extensions-prepare', help='预览差异，不写入或启动 MCP')
    extension_prepare.add_argument('--file', required=True)
    extension_apply = commands.add_parser('extensions-apply', help='执行用户已经审阅的扩展动作')
    extension_apply.add_argument('--file', required=True)
    extension_apply.add_argument('--expected-version', required=True)
    extension_apply.add_argument('--plan-id', required=True)
    extension_apply.add_argument('--request-id', required=True)
    state = commands.add_parser('state')
    state.add_argument('--query')
    state.add_argument('--project')
    state.add_argument('--view', choices=['all', 'inbox', 'done'], default='all')
    tasks = commands.add_parser('tasks', help='统一任务查询；旧 state 命令保持兼容')
    tasks.add_argument('--scope', choices=['all'], default='all')
    tasks.add_argument('--status', choices=['all', 'open', 'done'], default='all')
    group = tasks.add_mutually_exclusive_group()
    group.add_argument('--project')
    group.add_argument('--unassigned', action='store_true')
    tasks.add_argument('--query')
    tasks.add_argument('--date')
    export = commands.add_parser('export')
    export.add_argument('--out', required=True, help='New output file; existing files are never overwritten')
    apply = commands.add_parser('apply')
    apply.add_argument('--expected-version', type=int, required=True)
    apply.add_argument('--request-id', required=True)
    apply.add_argument('--file', required=True, help='JSON action file, or - for stdin')
    apply.add_argument('--date')
    args = parser.parse_args()
    config = json.loads((Path(__file__).resolve().parents[1] / 'config.json').read_text())
    url = args.url or config['url']
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != 'http' or parsed.hostname != '127.0.0.1' or parsed.username or parsed.password or parsed.path not in ['', '/'] or parsed.query or parsed.fragment:
        raise ValueError('仅允许 http://127.0.0.1:PORT 本机地址')
    if not parsed.port:
        raise ValueError('地址必须包含端口')
    token_file = Path(args.data_dir or config['data_dir']).expanduser() / 'agent-token'
    token = token_file.read_text().strip()
    if not re.fullmatch(r'[a-f0-9]{64}', token):
        raise ValueError('本机凭证格式异常，请检查服务数据目录')
    route = '/api/v1/capabilities' if args.command == 'capabilities' else '/api/v1/state'
    if args.command == 'tasks':
        params = {'scope': args.scope, 'status': args.status}
        for key, value in [('projectId', args.project), ('query', args.query), ('day', args.date)]:
            if value is not None:
                params[key] = value
        if args.unassigned:
            params['unassigned'] = '1'
        route = '/api/v1/tasks?' + urllib.parse.urlencode(params)
    payload = None
    method = None
    proxy_commands = {
        'proxy-state': 'state', 'proxy-discover': 'discover', 'proxy-prepare': 'prepare',
        'proxy-apply': 'apply', 'proxy-login-state': 'loginState', 'proxy-quota': 'read',
        'proxy-test': 'test', 'proxy-requests': 'requests', 'proxy-read': 'read',
        'pi-state': 'read', 'pi-prepare': 'read',
    }
    if args.command in proxy_commands:
        operation = proxy_commands[args.command]
        route = '/api/v1/proxy/' + operation
        if args.command == 'proxy-quota':
            if not re.fullmatch(r'qwenwork|qoder|qoder-cn|workbuddy|agy|grok|kimi|codex|copilot|custom:[a-zA-Z0-9_-]{1,100}', args.source):
                raise ValueError('不支持此来源的额度查询')
            payload = {'resource': 'qoder.credits' if args.source == 'qoder' else args.source + '.quota'}
        elif args.command in ['proxy-discover', 'proxy-login-state', 'proxy-test']:
            payload = {}
            if args.source is not None:
                if not re.fullmatch(r'[a-zA-Z0-9:_-]{1,100}', args.source):
                    raise ValueError('代理来源 ID 无效')
                payload['sourceId'] = args.source
        elif args.command == 'proxy-requests':
            if not 1 <= args.limit <= 1000:
                raise ValueError('记录数量需为 1–1000 的整数')
            payload = {'limit': args.limit}
        elif operation == 'read':
            options = read_json(args.options_file) if args.options_file is not None else {}
            if not isinstance(options, dict):
                raise ValueError('读取选项必须为 JSON 对象')
            if args.api is not None:
                options['api'] = args.api
            if args.refresh:
                options['refresh'] = True
            payload = {'resource': args.resource, 'options': options}
        elif args.command in ['proxy-prepare', 'proxy-apply']:
            payload = {'action': read_json(args.file)}
            if args.command == 'proxy-apply':
                payload.update({'requestId': args.request_id, 'expectedVersion': args.expected_version})
    extension_commands = {
        'extensions-state': 'state', 'extensions-diagnostics': 'diagnostics', 'extensions-refresh': 'refresh',
        'extension-detail': 'objects', 'extension-operation': 'operations', 'extensions-prepare': 'prepare',
        'extensions-apply': 'actions', 'extension-probe-start': 'probes', 'extension-probe-get': 'probes',
        'extension-probe-cancel': 'probes',
    }
    if args.command in extension_commands:
        operation = extension_commands[args.command]
        route = '/api/v1/extensions/' + operation
        if operation == 'refresh':
            payload = {}
        if operation in ['objects', 'operations', 'probes']:
            if not re.fullmatch(r'[a-zA-Z0-9_-]{1,100}', args.id):
                raise ValueError('扩展或操作 ID 无效')
            if args.command == 'extension-probe-start':
                payload = {'id': args.id, 'expectedVersion': args.expected_version}
            else:
                route += '/' + args.id
            if args.command == 'extension-probe-cancel':
                method = 'DELETE'
        if args.command == 'extension-detail' and args.file:
            route += '?' + urllib.parse.urlencode({'file': args.file})
        if args.command in ['extensions-prepare', 'extensions-apply']:
            payload = {'action': read_json(args.file)}
            if args.command == 'extensions-apply':
                payload.update({'requestId': args.request_id, 'expectedVersion': args.expected_version, 'planId': args.plan_id})
    if args.command == 'apply':
        payload = {'requestId': args.request_id, 'expectedVersion': args.expected_version, 'action': read_json(args.file)}
        if args.date:
            payload['day'] = args.date
        route = '/api/v1/actions'
    request = urllib.request.Request(url.rstrip('/') + route, method=method,
                                     data=json.dumps(payload, ensure_ascii=False).encode() if payload is not None else None,
                                     headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        if args.command in extension_commands or args.command in proxy_commands:
            check = urllib.request.Request(url.rstrip('/') + '/api/v1/capabilities', headers={'Authorization': 'Bearer ' + token})
            with opener.open(check, timeout=15) as response:
                caps = json.load(response)
            domain = 'proxy' if args.command in proxy_commands else 'extensions'
            supported = caps.get(domain)
            if args.command == 'proxy-quota' and not (supported or {}).get('read'):
                raise ValueError('当前服务尚未声明支持账户额度查询，请升级 Daylight')
            if not supported:
                raise ValueError('服务尚不支持此功能，请升级服务；不得直接编辑数据文件')
            if operation in ['test', 'requests', 'read', 'refresh', 'probes'] and not supported.get(operation):
                raise ValueError(f'当前服务尚未声明支持 {domain}.{operation}，请升级 Daylight')
        with opener.open(request, timeout=15) as response:
            result = json.load(response)
    except urllib.error.HTTPError as error:
        try:
            detail = json.loads(error.read())
        except (ValueError, UnicodeError):
            detail = {'error': '本地接口返回错误'}
        if args.command == 'tasks' and error.code == 404 and detail.get('error') == '接口不存在':
            detail['hint'] = '服务尚不支持统一任务查询，请使用 state --view all|inbox|done'
        print(json.dumps({'httpStatus': error.code, **detail}, ensure_ascii=False).replace(token, '[已隐藏]'), file=sys.stderr)
        return 1
    if args.command == 'state':
        tasks = result['state']['tasks']
        projects = {p['id']: p for p in result['state']['projects']}
        if args.view == 'inbox':
            tasks = [t for t in tasks if t['projectId'] is None and t['status'] != 'done']
        elif args.view == 'done':
            tasks = [t for t in tasks if t['status'] == 'done']
        if args.project:
            tasks = [t for t in tasks if t['projectId'] == args.project]
        if args.query:
            tasks = [t for t in tasks if args.query.casefold() in (t['title'] + ' ' + t['notes'] + ' ' + projects.get(t['projectId'], {}).get('name', '')).casefold()]
        result['matchingTasks'] = tasks
    if args.command == 'export':
        output = Path(args.out).expanduser()
        with output.open('x', encoding='utf8') as stream:
            json.dump(result['state'], stream, ensure_ascii=False, indent=2)
        print(json.dumps({'exported': str(output.resolve()), 'version': result['version']}, ensure_ascii=False))
    else:
        print(json.dumps(result, ensure_ascii=False, indent=2).replace(token, '[已隐藏]'))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, urllib.error.URLError) as error:
        print(json.dumps({'error': str(error), 'hint': '检查 config.json 和本地服务；不确定的写操作只用原 request ID 与原参数重试'}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
