import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../public/model.js';
import { sidebarContent, revealNavigationItem } from '../public/components/sidebar.js';
import { icon } from '../public/components/icons.js';

test('sidebar shows six page tabs, without focus statistics, project lists or save-status labels', () => {
  for (const view of ['all', 'proxy', 'settings']) {
    for (const busy of [false, true]) {
      const html = sidebarContent({ state: initialState(), view, busy });
      const item = id => html.match(new RegExp(`<button class="nav-item[^>]*data-view="${id}"[^>]*>[\\s\\S]*?</button>`))?.[0] || '';
      assert.equal((html.match(/data-view=/g)||[]).length,6);
      assert.doesNotMatch(html, /data-view="(ai|focus|calendar)"|专注统计/);
      assert.match(html, /data-view="extensions"/);
      assert(item('proxy').includes(icon('grid')));
      assert(item('extensions').includes(icon('plug')));
      assert(!item('extensions').includes(icon('grid')));
      assert.doesNotMatch(html, /本地工作空间|更改已保存到本机|正在保存…|local-badge|project-full|project-nav/);
      assert.match(html,/data-view="settings"/);
      assert.match(html,/data-view="update"/);
      assert.ok(html.indexOf('data-view="update"') < html.indexOf('data-view="settings"'), 'update comes before settings');
      assert.doesNotMatch(html, /data-app-update/);
      if (view === 'settings') assert.match(html,/data-view="settings" aria-current="page"/);
      assert.doesNotMatch(html, /data-view="update" aria-current/);
      assert.match(html, /data-action="new"/);
      assert.match(html, /data-view="proxy"/);
    }
  }
  assert.match(sidebarContent({ state: initialState(), view: 'all', updateAvailable: true }), /data-view="update"[^>]*>[\s\S]*data-app-update>有更新[\s\S]*data-view="settings"/);
  assert.doesNotMatch(sidebarContent({ state: initialState(), view: 'all', updateAvailable: true }).split('data-view="settings"')[1], /data-app-update/);
  assert.match(sidebarContent({ state: initialState(), view: 'update' }), /data-view="update" aria-current="page"/);
});

test('sidebar reveals clipped items locally and uses only the horizontal navigation on mobile', t => {
  const sidebar = { overflowY:'auto', scrollTop:8, clientTop:1, clientHeight:90, scrollHeight:140, getBoundingClientRect:()=>({top:10}) };
  const nav = { scrollLeft:0, clientLeft:0, clientWidth:100, scrollWidth:100, getBoundingClientRect:()=>({left:0}) };
  const item = { closest:selector=>selector==='.sidebar'?sidebar:nav, getBoundingClientRect:()=>({top:81,bottom:111,left:75,right:125}) };
  globalThis.getComputedStyle = element => element;
  t.after(() => { delete globalThis.getComputedStyle; });
  const target = { closest(selector) { return selector === '.page-navigation .nav-item' ? item : null; } };
  revealNavigationItem(target);
  assert.equal(sidebar.scrollTop,18);
  assert.equal(nav.scrollLeft,0);
  sidebar.overflowY='hidden';nav.scrollWidth=200;
  revealNavigationItem(target);
  assert.equal(sidebar.scrollTop,18);
  assert.equal(nav.scrollLeft,25);
  revealNavigationItem({ closest() { return null; } });
  assert.equal(nav.scrollLeft,25);
});
