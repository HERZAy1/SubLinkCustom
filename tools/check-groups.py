#!/usr/bin/env python3
"""Structural check of a rendered profile: group pairs, app-group entries, rule targets.

Usage: python3 tools/check-groups.py /tmp/profile.yaml
"""
import re
import sys

path = sys.argv[1] if len(sys.argv) > 1 else '/tmp/profile.yaml'
text = open(path, encoding='utf-8').read()

# Only the proxy-groups section matters: inline/local mode repeats `- name:` inside `proxies:`.
m = re.search(r'(?m)^proxy-groups:[ \t]*\n(.*?)(?=^\S|\Z)', text, re.S)
if not m:
    sys.exit('缺少 proxy-groups:')
section = m.group(1)


def entries_of(block):
    flow = re.search(r'^\s*proxies:\s*\[(.*)\]\s*$', block, re.M)
    if flow:
        return [p.strip().strip('\'"') for p in flow.group(1).split(',') if p.strip()]
    out, inside = [], False
    for line in block.splitlines():
        if re.match(r'^\s*proxies:\s*$', line):
            inside = True
            continue
        if inside:
            item = re.match(r'^\s*-\s+(.+)$', line)
            if item:
                out.append(item.group(1).strip().strip('\'"'))
            elif line.strip():
                break
    return out


groups = {}
for block in re.split(r'\n(?=  - name: )', '\n' + section):
    name_m = re.search(r'^\s*- name: (.+)$', block, re.M)
    if not name_m:
        continue
    name = name_m.group(1).strip().strip('\'"')
    type_m = re.search(r'^\s*type: (.+)$', block, re.M)
    groups[name] = {'type': type_m.group(1).strip() if type_m else '', 'entries': entries_of(block)}

core = {'Proxies', '🐟 漏网之鱼'}
# The global url-test group is opt-in (ProfileOptions.autoGroup, off by default): when it
# is emitted it is a core group and every App group must offer it; when it is not, no
# group may reference it.
AUTO_GROUP = '♻️ 自动选择'
if AUTO_GROUP in groups:
    core.add(AUTO_GROUP)
required_in_app = ['Proxies'] + ([AUTO_GROUP] if AUTO_GROUP in groups else [])
others = [n for n in groups if n not in core]
bases = {n[:-len(' AUTO')] for n in groups if n.endswith(' AUTO')}
subs = {b for b in bases if groups.get(b, {}).get('entries', [])[:1] == [b + ' AUTO']}
auto_names = {b + ' AUTO' for b in subs}
apps = [n for n in others if n not in subs and n not in auto_names]

print('订阅对:', sorted(subs))
print('应用组:', len(apps), '个 —', apps)
assert subs, '没有任何订阅的 <订阅名> / <订阅名> AUTO 组'
for base in subs:
    assert groups[base + ' AUTO']['type'] == 'url-test', base + ' AUTO 不是 url-test'

bad = []
for name in apps:
    entries = groups[name]['entries']
    for required in required_in_app:
        if required not in entries:
            bad.append('%s 缺少核心选项 %s' % (name, required))
    if not any(e in subs for e in entries):
        bad.append('%s 缺少订阅的 <订阅名> 组' % name)
    if not any(e.endswith(' AUTO') and e[:-len(' AUTO')] in subs for e in entries):
        bad.append('%s 缺少订阅的 <订阅名> AUTO 组' % name)
    if 'REJECT' not in entries or 'DIRECT' not in entries:
        bad.append('%s 缺少 REJECT/DIRECT' % name)
assert not bad, bad

RULE_TYPES = ('MATCH', 'GEOIP', 'GEOSITE', 'DOMAIN', 'DOMAIN-SUFFIX', 'DOMAIN-KEYWORD', 'DOMAIN-REGEX',
              'RULE-SET', 'IP-CIDR', 'IP-CIDR6', 'IP-SUFFIX', 'IP-ASN', 'PROCESS-NAME', 'PROCESS-PATH',
              'DST-PORT', 'SRC-PORT', 'SRC-IP-CIDR', 'AND', 'OR', 'NOT', 'SUB-RULE', 'IN-TYPE', 'NETWORK')
builtin = {'DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'}
targets, missing = set(), []
for line in text.splitlines():
    s = line.strip()
    if not s.startswith('- ') or s.startswith('- name:'):
        continue
    body = s[2:]
    if body.split(',')[0] not in RULE_TYPES:
        continue
    target = body.split(',')[-1].strip()
    if target in ('no-resolve', 'src'):
        continue
    targets.add(target)
    if target not in groups and target not in builtin:
        missing.append(body)
assert not missing, '规则指向了不存在的代理组: %s' % missing[:5]
print('规则出口:', len(targets), '种，全部命中已生成的组')
print('OK: %d 个应用组各一行，%d 个订阅对' % (len(apps), len(subs)))
