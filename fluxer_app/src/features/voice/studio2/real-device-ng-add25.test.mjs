// 全部修正B（ミキサーUI/操作）: reference-parity-audit-f466233 の
// フェーダー/パン/インサート/Esc層/メニュースクロール/パラメータ追従を
// 純ロジック（sheetCore）で実行証明する。文字列存在検査にしない。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {
	clearInsertParams,
	createEscapeStack,
	createSharedStore,
	derivePttState,
	FADER_TAPER,
	faderDbToFraction,
	faderDragDb,
	faderFractionToDb,
	formatFaderDb,
	formatPan,
	knobDragValue,
	menuScrollCloses,
	meterDbToFraction,
	parseInsertDragData,
	parsePanInput,
	remapInsertParams,
	snapFaderDb,
	snapKnobValue,
	updateClipLatch,
} from './sheetCore.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const panel = readFileSync(join(here, 'StudioPanel.tsx'), 'utf8');

test('フェーダーテーパー折れ線が正本数値どおりで往復する', () => {
	assert.deepEqual(FADER_TAPER, [[-60, 0.06], [-40, 0.18], [-30, 0.28], [-20, 0.42], [-15, 0.52], [-10, 0.62], [-5, 0.69], [0, 0.75], [6, 0.88], [12, 1]]);
	for (const [db, fraction] of FADER_TAPER) {
		assert.equal(faderDbToFraction(db), fraction, `${db}dB`);
		assert.ok(Math.abs(faderFractionToDb(fraction) - db) < 1e-9, `${fraction}`);
	}
	// 区間内は線形補間: -2.5dB は 0.69..0.75 の中点
	assert.ok(Math.abs(faderDbToFraction(-2.5) - 0.72) < 1e-9);
	assert.equal(faderDbToFraction(-99), 0.06);
	assert.equal(faderDbToFraction(99), 1);
	assert.equal(faderFractionToDb(0), -60);
});

test('0dBスナップ±0.25と5桁単一フォーマッタ', () => {
	assert.equal(snapFaderDb(0.25), 0);
	assert.equal(snapFaderDb(-0.25), 0);
	assert.equal(snapFaderDb(0.26), 0.26);
	assert.equal(snapFaderDb(-0.26), -0.26);
	for (const db of [-60, -40, -5, -0.5, 0, 6, 12]) {
		assert.equal(formatFaderDb(db).length, 5, `${db}: "${formatFaderDb(db)}"`);
	}
	assert.equal(formatFaderDb(0), '  0.0');
	assert.equal(formatFaderDb(12), '+12.0');
	assert.match(formatFaderDb(-60), /-∞/);
});

test('フェーダードラッグ: 掴みオフセット保持とShift切替で跳ばない', () => {
	// 高さ164px、0dB(0.75)から10px上 = fraction +10/164
	const moved = faderDragDb({startDb: 0, deltaPx: -10, heightPx: 164, fine: false});
	assert.ok(Math.abs(moved - faderFractionToDb(0.75 + 10 / 164)) < 1e-9);
	// 増分方式: 同じ総移動でもShift切替時点で値が跳ばない（増分0なら不変）
	const before = faderDragDb({startDb: -10, deltaPx: -20, heightPx: 164, fine: false});
	const afterToggle = faderDragDb({startDb: before, deltaPx: 0, heightPx: 164, fine: true});
	assert.equal(afterToggle, before);
	const fine = faderDragDb({startDb: before, deltaPx: -20, heightPx: 164, fine: true});
	const coarse = faderDragDb({startDb: before, deltaPx: -20, heightPx: 164, fine: false});
	assert.ok(fine > before && fine < coarse, 'Shiftは0.1倍で同じ方向へ小さく動く');
});

test('パン表示L100/C/R100・数値入力・スナップ・140/200px感度', () => {
	assert.equal(formatPan(-50), 'L100');
	assert.equal(formatPan(0), 'C');
	assert.equal(formatPan(50), 'R100');
	assert.equal(formatPan(-25), 'L50');
	assert.equal(parsePanInput('L100'), -50);
	assert.equal(parsePanInput('c'), 0);
	assert.equal(parsePanInput('R37'), 18.5);
	assert.equal(parsePanInput('-40'), -20);
	assert.equal(parsePanInput('abc'), null);
	assert.equal(snapKnobValue(1.5, [0, -50, 50], 2), 0);
	assert.equal(snapKnobValue(48.5, [0, -50, 50], 2), 50);
	assert.equal(snapKnobValue(10, [0, -50, 50], 2), 10);
	// パン140pxでフルスケール(100)、プリアンプ200pxでフルスケール(200)
	assert.equal(knobDragValue({startValue: 0, deltaPx: -140, fullScalePx: 140, min: -50, max: 50, fine: false}), 50);
	assert.equal(knobDragValue({startValue: 100, deltaPx: -100, fullScalePx: 200, min: 0, max: 200, fine: false}), 200);
	// Shift切替で跳ばない
	assert.equal(knobDragValue({startValue: 10, deltaPx: 0, fullScalePx: 140, min: -50, max: 50, fine: true}), 10);
});

test('Esc層スタックは最上層のみ消費する', () => {
	const stack = createEscapeStack();
	const closed = [];
	stack.push('sheet', () => closed.push('sheet'));
	const disposeMenu = stack.push('menu', () => closed.push('menu'));
	stack.push('picker', () => closed.push('picker'));
	assert.equal(stack.handleEscape(), true);
	assert.deepEqual(closed, ['picker']);
	assert.equal(stack.handleEscape(), true);
	assert.deepEqual(closed, ['picker', 'menu']);
	disposeMenu();
	assert.equal(stack.handleEscape(), true);
	assert.deepEqual(closed, ['picker', 'menu', 'sheet']);
	assert.equal(stack.handleEscape(), false);
});

test('メニュー内スクロールでは閉じず、外スクロールでのみ閉じる', () => {
	const menu = {contains: (node) => node === 'inside' || node === menu};
	assert.equal(menuScrollCloses('inside', menu), false);
	assert.equal(menuScrollCloses(menu, menu), false);
	assert.equal(menuScrollCloses('outside', menu), true);
	assert.equal(menuScrollCloses(null, menu), true);
});

test('ドロップJSON検証: 不正形・範囲外・型違いを棄却', () => {
	assert.deepEqual(parseInsertDragData('{"from":2,"copy":true}', 10), {from: 2, copy: true});
	assert.deepEqual(parseInsertDragData('{"from":0}', 10), {from: 0, copy: false});
	assert.equal(parseInsertDragData('not json', 10), null);
	assert.equal(parseInsertDragData('{"from":10,"copy":false}', 10), null);
	assert.equal(parseInsertDragData('{"from":-1}', 10), null);
	assert.equal(parseInsertDragData('{"from":1.5}', 10), null);
	assert.equal(parseInsertDragData('{"from":"2"}', 10), null);
	assert.equal(parseInsertDragData('{"from":2,"copy":"yes"}', 10), null);
	assert.equal(parseInsertDragData('null', 10), null);
});

test('プラグインパラメータが移動/コピーに追従し除去で残らない', () => {
	const params = {
		'fixed-mono.0.iEQ.s1gain': 3,
		'fixed-mono.1.iCOMP.threshold': -12,
		'fixed-mono.2.iLIMIT.ceiling': -2,
		'bus.0.iEQ.s1gain': 9,
	};
	// 移動: slot0をslot2へ（splice順序 1,2,0）
	const moved = remapInsertParams(params, 'fixed-mono', [1, 2, 0]);
	assert.equal(moved['fixed-mono.2.iEQ.s1gain'], 3);
	assert.equal(moved['fixed-mono.0.iCOMP.threshold'], -12);
	assert.equal(moved['fixed-mono.1.iLIMIT.ceiling'], -2);
	assert.equal(moved['bus.0.iEQ.s1gain'], 9, '他トラック不変');
	// コピー: slot0をslot1へ複製（元も残る）
	const copied = remapInsertParams(params, 'fixed-mono', [0, 0, 2]);
	assert.equal(copied['fixed-mono.0.iEQ.s1gain'], 3);
	assert.equal(copied['fixed-mono.1.iEQ.s1gain'], 3);
	assert.equal(copied['fixed-mono.1.iCOMP.threshold'], undefined, '上書き先の旧値は残らない');
	// 除去: slot1のキーだけ消える
	const cleared = clearInsertParams(params, 'fixed-mono', 1);
	assert.equal(cleared['fixed-mono.1.iCOMP.threshold'], undefined);
	assert.equal(cleared['fixed-mono.0.iEQ.s1gain'], 3);
	assert.equal(params['fixed-mono.1.iCOMP.threshold'], -12, '入力は不変');
});

test('クリップラッチ・黄-6dB境界・PTT実送信導出', () => {
	assert.equal(updateClipLatch(false, -0.1), false);
	assert.equal(updateClipLatch(false, 0), true);
	assert.equal(updateClipLatch(true, -30), true, 'ラッチは信号が下がっても保持');
	assert.ok(Math.abs(meterDbToFraction(-6) - 0.9) < 1e-9, '-60..0スケールで-6dBは90%');
	assert.equal(derivePttState({pttEffective: true, held: true, selfMuted: false, publishing: true}), 'transmitting');
	assert.equal(derivePttState({pttEffective: true, held: true, selfMuted: true, publishing: true}), 'held-muted');
	assert.equal(derivePttState({pttEffective: true, held: true, selfMuted: false, publishing: false}), 'held-preview');
	assert.equal(derivePttState({pttEffective: true, held: false, selfMuted: false, publishing: true}), 'standby');
	assert.equal(derivePttState({pttEffective: false, held: true, selfMuted: false, publishing: true}), 'off');
});

test('tracks単一ストア: 複数購読でも所有は一つ、同一値で通知しない', () => {
	let saves = 0;
	const store = createSharedStore([{id: 'a'}], () => { saves += 1; });
	const seen = [];
	const unsub1 = store.subscribe(() => seen.push('one'));
	store.subscribe(() => seen.push('two'));
	const next = [{id: 'b'}];
	store.set(next);
	assert.equal(store.get(), next);
	assert.deepEqual(seen, ['one', 'two']);
	assert.equal(saves, 1);
	store.set(next);
	assert.equal(saves, 1, '同一参照の再設定で保存巻き戻しを起こさない');
	unsub1();
	store.set([{id: 'c'}]);
	assert.deepEqual(seen, ['one', 'two', 'two']);
});

test('パネル配線: カスタムフェーダー/右クリック/BYP・OFF/288pxピッカー/208pxセンド', () => {
	assert.doesNotMatch(panel, /className="studio2-fader"/, '回転ネイティブrangeフェーダーは廃止');
	assert.match(panel, /width: 26, height: 18/, 'フェーダーキャップ26x18');
	assert.match(panel, /onContextMenu/, 'インサート右クリックメニュー');
	assert.match(panel, /BYP/, 'バイパス表示');
	assert.match(panel, /width: 288/, '検索付きピッカー288px');
	assert.match(panel, /width: 208/, 'センドポップオーバー208px');
	assert.match(panel, /pointercancel/, 'pointercancel処理');
	assert.match(panel, /borderRadius: 0/, 'シートradius0');
});
