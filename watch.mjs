// ページ変更監視スクリプト
// 流れ: 取得 → 必要な部分だけ抽出 → 前回と比較 → 新しく増えたものがあれば Issue を作成 → 通知成功後に状態を保存
// 取得に失敗したときは「変更」ではなく「失敗」として扱い、状態を進めずに exit 1 する(Actions の失敗メールで気づける)
import fs from 'node:fs/promises';
import path from 'node:path';

const STATE_DIR = process.env.STATE_DIR || 'state';
const DRY_RUN = process.env.DRY_RUN === '1'; // 1 にすると Issue を作らず内容を表示するだけ
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

// ---------- 監視対象 ----------
const watchers = [
  {
    name: 'reserva-tsp',
    label: 'トレジャーストーンパーク 予約',
    url: 'https://reserva.be/tsp/reserve?mode=service_staff&search_evt_no=2deJwzMrc0NTMAAARkAT4',
    fetchItems: fetchReservaOpenDates,
    issueTitle: (added) => `[予約] 空きが出ました: ${added.map(fmtDate).join(', ')}`,
    issueBody: (added, current, url) =>
      [
        '新しく予約できるようになった日:',
        ...added.map((d) => `- **${fmtDate(d)}**`),
        '',
        `現在予約できる日(全${current.length}日): ${current.map(fmtDate).join(', ') || 'なし'}`,
        '',
        `予約ページ: ${url}`,
        '',
        '※ 確認時点の状況です。キャンセル枠はすぐ埋まることがあります。',
      ].join('\n'),
  },
  {
    name: 'hoyolab-hsr-codes',
    label: 'スターレイル シリアルコード一覧 (HoYoLAB)',
    url: 'https://www.hoyolab.com/article/24983841',
    fetchItems: () => fetchHoyolabCodes('24983841'),
    issueTitle: (added) => `[スタレ] 新しいシリアルコード: ${added.join(', ')}`,
    issueBody: (added, current, url) =>
      [
        '新しく追加されたコード:',
        ...added.map((c) => `- \`${c}\` → [自動入力リンク](https://hsr.hoyoverse.com/gift?code=${encodeURIComponent(c)})`),
        '',
        `記事: ${url}`,
        `現在掲載中のコード(${current.length}件): ${current.join(', ')}`,
      ].join('\n'),
  },
];

// ---------- 取得・抽出 ----------

// reserva: カレンダーで選択できる(=空きがある)日付を、表示できる月の分だけ集める
async function fetchReservaOpenDates(url) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ locale: 'ja-JP', userAgent: UA });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });

    // 本物のページが表示されたか(ボット判定ページなどで止められていないか)を確認
    await page
      .waitForFunction(() => document.body?.innerText.includes('予約に関する注意事項'), null, { timeout: 45_000 })
      .catch(() => {
        throw new Error('予約ページの本文が表示されませんでした(ボット判定でブロックされた可能性)');
      });

    // カレンダーが出るまで待つ。全日程満員だとカレンダー自体が出ないことがあるので、出なくてもエラーにはしない
    await page
      .waitForSelector('input[name=userselect_date]', { timeout: 20_000 })
      .catch(() => null);

    const open = new Set();
    for (let i = 0; i < 3; i++) {
      const ids = await page.$$eval('input[name=userselect_date]', (els) =>
        els.filter((e) => !e.disabled).map((e) => e.id),
      );
      ids.forEach((d) => open.add(d));

      const next = page.locator('a.cal__title__arrow:not(.is-hidden)[onclick*="reserve_next"]');
      if ((await next.count()) === 0) break;
      const before = (await page.locator('.cal__title__label').first().textContent())?.trim();
      await next.first().click();
      const moved = await page
        .waitForFunction(
          (prev) => document.querySelector('.cal__title__label')?.textContent.trim() !== prev,
          before,
          { timeout: 15_000 },
        )
        .then(() => true)
        .catch(() => false);
      if (!moved) break;
      await page.waitForTimeout(800);
    }
    return [...open].filter((d) => /^\d{8}$/.test(d)).sort();
  } finally {
    await browser.close();
  }
}

// HoYoLAB: 記事データの API から、自動入力リンク(gift?code=XXX)に含まれるコードを抜き出す
async function fetchHoyolabCodes(postId) {
  const api = `https://bbs-api-os.hoyolab.com/community/post/wapi/getPostFull?post_id=${postId}`;
  const res = await fetch(api, {
    headers: {
      'User-Agent': UA,
      Referer: 'https://www.hoyolab.com/',
      Origin: 'https://www.hoyolab.com',
      'x-rpc-language': 'ja-jp',
    },
  });
  if (!res.ok) throw new Error(`HoYoLAB API が HTTP ${res.status} を返しました`);
  const json = await res.json();
  if (json.retcode !== 0) throw new Error(`HoYoLAB API エラー: ${json.retcode} ${json.message}`);
  const content = json?.data?.post?.post?.content ?? '';
  const codes = [...new Set([...content.matchAll(/gift\?code=([A-Za-z0-9]+)/g)].map((m) => m[1]))];
  // 1件も取れない = 記事の書き方が変わった可能性が高いので「失敗」扱いにする
  if (codes.length === 0) throw new Error('コードが1件も見つかりませんでした(記事の構造が変わった可能性)');
  return codes;
}

// ---------- 通知 ----------

async function createIssue(title, body) {
  if (DRY_RUN || !process.env.GITHUB_TOKEN) {
    console.log(`--- [DRY RUN] Issue ---\n${title}\n\n${body}\n----------------------`);
    return;
  }
  const res = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/issues`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ title, body }),
  });
  if (!res.ok) throw new Error(`Issue 作成に失敗: HTTP ${res.status} ${await res.text()}`);
  const issue = await res.json();
  console.log(`Issue を作成しました: ${issue.html_url}`);
}

// ---------- 状態 ----------

async function readState(name) {
  try {
    return JSON.parse(await fs.readFile(path.join(STATE_DIR, `${name}.json`), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

async function writeState(name, items) {
  await fs.mkdir(STATE_DIR, { recursive: true });
  await fs.writeFile(path.join(STATE_DIR, `${name}.json`), JSON.stringify({ items }, null, 2) + '\n');
}

// ---------- 補助 ----------

function fmtDate(yyyymmdd) {
  const y = +yyyymmdd.slice(0, 4), m = +yyyymmdd.slice(4, 6), d = +yyyymmdd.slice(6, 8);
  const w = '日月火水木金土'[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${m}/${d}(${w})`;
}

// ---------- メイン ----------

let failed = false;
for (const w of watchers) {
  try {
    const current = await w.fetchItems(w.url);
    const prev = await readState(w.name);

    if (prev === null) {
      await writeState(w.name, current);
      console.log(`[${w.name}] baseline saved (${current.length}件)`);
      continue;
    }

    const added = current.filter((x) => !prev.items.includes(x));
    if (added.length > 0) {
      await createIssue(w.issueTitle(added), w.issueBody(added, current, w.url));
      console.log(`[${w.name}] changed: +${added.join(', ')}`);
    } else {
      console.log(`[${w.name}] 新規なし (${current.length}件)`);
    }

    // 通知が成功した後にだけ状態を進める(埋まった日・消えたコードもここで反映される)
    if (JSON.stringify(prev.items) !== JSON.stringify(current)) await writeState(w.name, current);
  } catch (e) {
    failed = true;
    console.error(`[${w.name}] FAILED: ${e.message}`);
  }
}
if (failed) process.exit(1);
