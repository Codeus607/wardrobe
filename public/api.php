<?php
// JSON API for the wardrobe app. Data lives in DATA_DIR (outside the web root):
//   wardrobe.sqlite   items, outfits, login tokens
//   raw/<id>.jpg      uploaded photos waiting for the home-server worker (deleted once processed)
//   img/<id>-cut-<v>.webp, img/<id>-photo-<v>.jpg   web copies sent back by the worker
// The full-size originals and cut-outs stay on the home server; this is only a web copy.
// Two kinds of callers:
//   the app (cookie login, password shared with the fitness app)
//   the worker (?w=..., Authorization: Bearer WORKER_TOKEN)
declare(strict_types=1);

require __DIR__ . '/config.php'; // defines DATA_DIR, AUTH_FILE, TIMEZONE, WORKER_TOKEN
date_default_timezone_set(defined('TIMEZONE') ? TIMEZONE : 'UTC');

header('X-Content-Type-Options: nosniff');

const COOKIE = 'wr_token';
const MAX_UPLOAD = 25 * 1024 * 1024;
const CATEGORIES = [
    't-shirt', 'long-sleeve', 'tank top', 'polo', 'shirt',
    'sweater', 'hoodie', 'sweatshirt', 'cardigan',
    'jacket', 'coat', 'blazer', 'gilet',
    'jeans', 'trousers', 'chinos', 'shorts', 'joggers', 'skirt', 'dress',
    'sneakers', 'shoes', 'boots', 'sandals',
    'cap', 'hat', 'beanie', 'scarf', 'belt', 'bag', 'other',
];
const OCCASIONS = ['sport', 'lounge', 'casual', 'going out', 'work', 'formal'];
const SEASONS = ['spring', 'summer', 'autumn', 'winter'];
const TEXT_FIELDS = ['name' => 60, 'pattern' => 20, 'material' => 40, 'brand' => 40, 'size' => 20, 'notes' => 500];
const LIST_FIELDS = ['colors' => null, 'occasions' => OCCASIONS, 'seasons' => SEASONS];

function out(array $data, int $code = 200): never
{
    http_response_code($code);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($data, JSON_UNESCAPED_UNICODE);
    exit;
}

function fail(string $msg, int $code = 400): never
{
    out(['error' => $msg], $code);
}

function db(): PDO
{
    static $pdo = null;
    if ($pdo) return $pdo;
    foreach (['', '/raw', '/img'] as $d) if (!is_dir(DATA_DIR . $d)) mkdir(DATA_DIR . $d, 0700, true);
    $pdo = new PDO('sqlite:' . DATA_DIR . '/wardrobe.sqlite');
    $pdo->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
    $pdo->setAttribute(PDO::ATTR_DEFAULT_FETCH_MODE, PDO::FETCH_ASSOC);
    $pdo->exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    $pdo->exec(<<<SQL
        CREATE TABLE IF NOT EXISTS items (
            id INTEGER PRIMARY KEY,
            parent_id INTEGER,                    -- set: this is the back side of that item
            status TEXT NOT NULL DEFAULT 'queued', -- queued, processing, review, ready, failed
            job INTEGER NOT NULL DEFAULT 1,       -- 1 = waiting for the worker
            kind TEXT NOT NULL DEFAULT 'new',     -- new photo, or redo from the photo already on the home server
            mode TEXT NOT NULL DEFAULT 'clean',   -- clean = AI-ironed product shot, cutout = just cut out the photo
            hint TEXT NOT NULL DEFAULT '',
            error TEXT NOT NULL DEFAULT '',
            name TEXT NOT NULL DEFAULT '',
            category TEXT NOT NULL DEFAULT '',
            colors TEXT NOT NULL DEFAULT '[]',
            pattern TEXT NOT NULL DEFAULT '',
            material TEXT NOT NULL DEFAULT '',
            brand TEXT NOT NULL DEFAULT '',
            size TEXT NOT NULL DEFAULT '',
            occasions TEXT NOT NULL DEFAULT '[]',
            seasons TEXT NOT NULL DEFAULT '[]',
            warmth INTEGER NOT NULL DEFAULT 0,
            notes TEXT NOT NULL DEFAULT '',
            ai TEXT,                              -- the tags the vision model suggested
            img INTEGER NOT NULL DEFAULT 0,       -- version of the web copy, 0 = none yet
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS outfits (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            items TEXT NOT NULL,                  -- {"top": 12, "bottom": 7, ...}
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS renders (
            id INTEGER PRIMARY KEY,
            items TEXT NOT NULL,                  -- {"tops": 12, "bottom": 7, ...}
            hint TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'queued', -- queued, processing, ready, failed
            error TEXT NOT NULL DEFAULT '',
            img INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS tokens (
            hash TEXT PRIMARY KEY,
            created_at INTEGER NOT NULL,
            last_used INTEGER NOT NULL
        );
    SQL);
    if (!in_array('render_id', array_column($pdo->query('PRAGMA table_info(outfits)')->fetchAll(), 'name'), true))
        $pdo->exec('ALTER TABLE outfits ADD COLUMN render_id INTEGER');
    return $pdo;
}

function q(string $sql, array $args = []): PDOStatement
{
    $st = db()->prepare($sql);
    $st->execute($args);
    return $st;
}

function meta(string $k, string $default = ''): string
{
    $v = q('SELECT v FROM meta WHERE k = ?', [$k])->fetchColumn();
    return $v === false ? $default : (string)$v;
}

function set_meta(array $kv): void
{
    foreach ($kv as $k => $v) q('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', [$k, (string)$v]);
}

function avatar_state(): array
{
    return ['status' => meta('avatar_status', 'none'), 'img' => (int)meta('avatar_img', '0'),
            'error' => meta('avatar_error'), 'hint' => meta('avatar_hint'), 'updated_at' => (int)meta('avatar_updated', '0')];
}

function render_row(int $id): array
{
    return q('SELECT * FROM renders WHERE id = ?', [$id])->fetch() ?: fail('Render not found', 404);
}

function public_render(array $r): array
{
    return ['id' => (int)$r['id'], 'items' => json_decode($r['items'], true) ?: [], 'hint' => $r['hint'], 'status' => $r['status'],
            'error' => $r['error'], 'img' => (int)$r['img'], 'created_at' => (int)$r['created_at']];
}

function slot_items(array $in): array
{
    $out = [];
    foreach ($in as $slot => $id) {
        $slot = preg_replace('/[^a-z]/', '', (string)$slot);
        $id = (int)$id;
        if ($slot !== '' && $id && q('SELECT 1 FROM items WHERE id = ? AND parent_id IS NULL', [$id])->fetchColumn()) $out[$slot] = $id;
    }
    ksort($out);
    return $out;
}

function save_upload(array $f, string $dest): void
{
    if ($f['error'] !== UPLOAD_ERR_OK) fail('The upload failed (code ' . $f['error'] . ')');
    if ($f['size'] > MAX_UPLOAD) fail('Photo too large');
    $info = @getimagesize($f['tmp_name']);
    if (!$info || !in_array($info[2], [IMAGETYPE_JPEG, IMAGETYPE_WEBP, IMAGETYPE_PNG], true)) fail('Not a photo');
    move_uploaded_file($f['tmp_name'], $dest);
}

function item(int $id): array
{
    return q('SELECT * FROM items WHERE id = ?', [$id])->fetch() ?: fail('Item not found', 404);
}

function public_item(array $r): array
{
    foreach (['colors', 'occasions', 'seasons'] as $k) $r[$k] = json_decode($r[$k], true) ?: [];
    $r['ai'] = $r['ai'] ? json_decode($r['ai'], true) : null;
    foreach (['id', 'parent_id', 'job', 'warmth', 'img', 'created_at', 'updated_at'] as $k) $r[$k] = $r[$k] === null ? null : (int)$r[$k];
    return $r;
}

function img_path(int $id, string $kind, int $v): string
{
    return DATA_DIR . "/img/$id-$kind-$v." . ($kind === 'cut' ? 'webp' : 'jpg');
}

function delete_files(int $id): void
{
    foreach (glob(DATA_DIR . "/img/$id-*") ?: [] as $f) unlink($f);
    @unlink(DATA_DIR . "/raw/$id.jpg");
}

// ---------- worker (home server) ----------

function worker(string $action): never
{
    $h = $_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '';
    if (!defined('WORKER_TOKEN') || strlen(WORKER_TOKEN) < 32 || !hash_equals('Bearer ' . WORKER_TOKEN, $h)) fail('Not allowed', 403);
    $now = time();
    q('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', ['worker_seen', (string)$now]);
    $id = (int)($_REQUEST['id'] ?? 0);

    switch ($action) {
        case 'jobs':
            // a job stuck in "processing" for 30 min (worker restarted) goes back in the queue
            q("UPDATE items SET status = 'queued' WHERE job = 1 AND status = 'processing' AND updated_at < ?", [$now - 1800]);
            // a back side uses its front's category and a "back of the garment" prompt
            $rows = q("SELECT i.id, i.kind, i.mode, i.hint, COALESCE(NULLIF(p.category, ''), i.category) AS category,
                              i.ai IS NULL AND i.parent_id IS NULL AS tag, i.parent_id IS NOT NULL AS back
                       FROM items i LEFT JOIN items p ON p.id = i.parent_id
                       WHERE i.job = 1 AND i.status = 'queued' ORDER BY i.id LIMIT 10")->fetchAll();
            foreach ($rows as &$r) { $r['id'] = (int)$r['id']; $r['tag'] = (bool)$r['tag']; $r['back'] = (bool)$r['back']; }
            unset($r);
            q("UPDATE renders SET status = 'queued' WHERE status = 'processing' AND updated_at < ?", [$now - 1800]);
            if (meta('avatar_status') === 'processing' && (int)meta('avatar_updated') < $now - 1800) set_meta(['avatar_status' => 'queued']);
            $avatar = null;
            if (meta('avatar_status') === 'queued')
                $avatar = ['photos' => count(glob(DATA_DIR . '/raw/avatar-*.jpg') ?: []), 'hint' => meta('avatar_hint')];
            $renders = [];
            foreach (q("SELECT * FROM renders WHERE status = 'queued' ORDER BY id LIMIT 5")->fetchAll() as $r) {
                $its = [];
                foreach (json_decode($r['items'], true) ?: [] as $slot => $iid) {
                    $it = q('SELECT id, name, category, colors FROM items WHERE id = ?', [(int)$iid])->fetch();
                    if ($it) $its[] = ['id' => (int)$it['id'], 'slot' => $slot, 'name' => $it['name'], 'category' => $it['category'],
                                       'colors' => json_decode($it['colors'], true) ?: []];
                }
                $renders[] = ['id' => (int)$r['id'], 'hint' => $r['hint'], 'items' => $its];
            }
            out(['jobs' => $rows, 'avatar' => $avatar, 'renders' => $renders]);
        case 'avatar_raw':
            $f = DATA_DIR . '/raw/avatar-' . (int)($_GET['n'] ?? 0) . '.jpg';
            if (!is_file($f)) fail('No such photo', 404);
            header('Content-Type: image/jpeg');
            readfile($f);
            exit;
        case 'avatar_claim':
            set_meta(['avatar_status' => 'processing', 'avatar_error' => '', 'avatar_updated' => $now]);
            out(['ok' => true]);
        case 'avatar_result':
            $v = (int)meta('avatar_img', '0') + 1;
            save_upload($_FILES['avatar'] ?? ['error' => UPLOAD_ERR_NO_FILE], DATA_DIR . "/img/avatar-$v.webp");
            @unlink(DATA_DIR . '/img/avatar-' . ($v - 1) . '.webp');
            foreach (glob(DATA_DIR . '/raw/avatar-*.jpg') ?: [] as $f) unlink($f);
            set_meta(['avatar_status' => 'ready', 'avatar_img' => $v, 'avatar_updated' => $now]);
            out(['ok' => true]);
        case 'avatar_fail':
            set_meta(['avatar_status' => 'failed', 'avatar_error' => mb_substr((string)($_POST['error'] ?? ''), 0, 300), 'avatar_updated' => $now]);
            out(['ok' => true]);
        case 'render_claim':
            q("UPDATE renders SET status = 'processing', error = '', updated_at = ? WHERE id = ?", [$now, $id]);
            out(['ok' => true]);
        case 'render_result':
            $r = render_row($id);
            $v = (int)$r['img'] + 1;
            save_upload($_FILES['render'] ?? ['error' => UPLOAD_ERR_NO_FILE], DATA_DIR . "/img/render-$id-$v.webp");
            @unlink(DATA_DIR . "/img/render-$id-" . ($v - 1) . '.webp');
            q("UPDATE renders SET status = 'ready', img = ?, updated_at = ? WHERE id = ?", [$v, $now, $id]);
            out(['ok' => true]);
        case 'render_fail':
            q("UPDATE renders SET status = 'failed', error = ?, updated_at = ? WHERE id = ?", [mb_substr((string)($_POST['error'] ?? ''), 0, 300), $now, $id]);
            out(['ok' => true]);
        case 'raw':
            $f = DATA_DIR . "/raw/$id.jpg";
            if (!is_file($f)) fail('No photo waiting for this item', 404);
            header('Content-Type: image/jpeg');
            header('Content-Length: ' . filesize($f));
            readfile($f);
            exit;
        case 'claim':
            q("UPDATE items SET status = 'processing', error = '', updated_at = ? WHERE id = ?", [$now, $id]);
            out(['ok' => true]);
        case 'result':
            $it = item($id);
            $v = (int)$it['img'] + 1;
            foreach (['cutout' => 'cut', 'photo' => 'photo'] as $field => $kind) {
                $f = $_FILES[$field] ?? null;
                if (!$f || $f['error'] !== UPLOAD_ERR_OK) fail("Missing $field");
                move_uploaded_file($f['tmp_name'], img_path($id, $kind, $v));
            }
            foreach (['cut', 'photo'] as $kind) @unlink(img_path($id, $kind, (int)$it['img']));
            $set = ['status' => 'review', 'job' => 0, 'img' => $v, 'error' => '', 'kind' => 'redo', 'updated_at' => $now];
            $tags = json_decode($_POST['tags'] ?? '', true);
            if (is_array($tags) && $tags) {
                $set['ai'] = json_encode($tags, JSON_UNESCAPED_UNICODE);
                // fill in only what the user hasn't set themselves
                foreach (['name', 'pattern', 'material', 'brand'] as $k)
                    if ($it[$k] === '' && is_string($tags[$k] ?? null)) $set[$k] = mb_substr(trim($tags[$k]), 0, TEXT_FIELDS[$k]);
                if ($it['category'] === '' && in_array($tags['category'] ?? '', CATEGORIES, true)) $set['category'] = $tags['category'];
                foreach (['colors', 'occasions', 'seasons'] as $k)
                    if ($it[$k] === '[]' && is_array($tags[$k] ?? null)) $set[$k] = json_encode(clean_list($k, $tags[$k]));
                if (!(int)$it['warmth'] && is_int($tags['warmth'] ?? null)) $set['warmth'] = max(1, min(5, $tags['warmth']));
            }
            update_item($id, $set);
            @unlink(DATA_DIR . "/raw/$id.jpg");
            out(['ok' => true]);
        case 'fail':
            update_item($id, ['status' => 'failed', 'job' => 0, 'error' => mb_substr((string)($_POST['error'] ?? 'unknown error'), 0, 300), 'updated_at' => $now]);
            out(['ok' => true]);
        case 'export':
            out(export());
    }
    fail('Unknown worker action', 404);
}

function export(): array
{
    return [
        'exported_at' => date('c'),
        'items' => array_map('public_item', q('SELECT * FROM items ORDER BY id')->fetchAll()),
        'outfits' => array_map(fn($o) => ['id' => (int)$o['id'], 'name' => $o['name'], 'items' => json_decode($o['items'], true),
            'render_id' => $o['render_id'] === null ? null : (int)$o['render_id'], 'created_at' => (int)$o['created_at']],
            q('SELECT * FROM outfits ORDER BY id')->fetchAll()),
        'renders' => array_map('public_render', q('SELECT * FROM renders ORDER BY id')->fetchAll()),
        'avatar' => avatar_state(),
    ];
}

function update_item(int $id, array $set): void
{
    if (!$set) return;
    $cols = implode(', ', array_map(fn($k) => "$k = ?", array_keys($set)));
    q("UPDATE items SET $cols WHERE id = ?", [...array_values($set), $id]);
}

function clean_list(string $k, array $v): array
{
    $v = array_values(array_unique(array_filter(array_map(fn($x) => mb_substr(trim((string)$x), 0, 20), $v), 'strlen')));
    if (LIST_FIELDS[$k]) $v = array_values(array_intersect($v, LIST_FIELDS[$k]));
    return array_slice($v, 0, 6);
}

// ---------- auth (password shared with the fitness app) ----------

function auth_data(): array
{
    if (!is_file(AUTH_FILE)) fail('No password set on the server yet', 503);
    return json_decode((string)file_get_contents(AUTH_FILE), true) ?: [];
}

function authed(): bool
{
    $t = $_COOKIE[COOKIE] ?? '';
    if (!is_string($t) || strlen($t) !== 64) return false;
    // logins older than the last password change are void
    $st = q('UPDATE tokens SET last_used = ? WHERE hash = ? AND created_at >= ?', [time(), hash('sha256', $t), (int)(auth_data()['changed_at'] ?? 0)]);
    return $st->rowCount() > 0;
}

function set_cookie(string $value, int $expires): void
{
    setcookie(COOKIE, $value, ['expires' => $expires, 'path' => '/', 'secure' => true, 'httponly' => true, 'samesite' => 'Strict']);
}

function login(string $pw): void
{
    auth_data();
    $fh = fopen(AUTH_FILE, 'c+');
    flock($fh, LOCK_EX);
    $auth = json_decode(stream_get_contents($fh), true) ?: [];
    $now = time();
    $fails = array_values(array_filter($auth['fails'] ?? [], fn($t) => $t > $now - 900));
    $ok = count($fails) < 5 && password_verify($pw, $auth['hash'] ?? '');
    if (!$ok && count($fails) < 5) $fails[] = $now;
    $auth['fails'] = $ok ? [] : $fails;
    ftruncate($fh, 0);
    rewind($fh);
    fwrite($fh, json_encode($auth));
    fclose($fh);
    if (count($fails) >= 5 && !$ok) fail('Too many attempts, try again in 15 minutes', 429);
    if (!$ok) {
        usleep(400000);
        fail('Wrong password', 401);
    }
    $token = bin2hex(random_bytes(32));
    q('INSERT INTO tokens (hash, created_at, last_used) VALUES (?, ?, ?)', [hash('sha256', $token), $now, $now]);
    set_cookie($token, $now + 365 * 86400);
}

// ---------- app ----------

function state(): array
{
    $seen = (int)(q("SELECT v FROM meta WHERE k = 'worker_seen'")->fetchColumn() ?: 0);
    return export() + ['worker_seen' => $seen, 'now' => time(), 'categories' => CATEGORIES, 'occasions' => OCCASIONS, 'seasons' => SEASONS];
}

function upload(): array
{
    $f = $_FILES['photo'] ?? null;
    if (!$f || $f['error'] !== UPLOAD_ERR_OK) fail('The upload failed (code ' . ($f['error'] ?? '?') . ')');
    if ($f['size'] > MAX_UPLOAD) fail('Photo too large');
    $info = @getimagesize($f['tmp_name']);
    if (!$info || $info[2] !== IMAGETYPE_JPEG) fail('Only JPEG photos (the app converts them for you)');
    $now = time();
    $mode = ($_POST['mode'] ?? '') === 'cutout' ? 'cutout' : 'clean';
    $replace = (int)($_POST['replace'] ?? 0);
    $parent = (int)($_POST['parent'] ?? 0);
    if ($replace) {
        // a new photo for an existing item: the worker keeps the old original
        $id = (int)item($replace)['id'];
        update_item($id, ['status' => 'queued', 'job' => 1, 'kind' => 'new', 'mode' => $mode, 'error' => '', 'updated_at' => $now]);
    } else {
        if ($parent && item($parent)['parent_id'] !== null) fail('That item is itself a back side');
        q('INSERT INTO items (parent_id, mode, created_at, updated_at) VALUES (?, ?, ?, ?)', [$parent ?: null, $mode, $now, $now]);
        $id = (int)db()->lastInsertId();
        if ($parent) back_of($id, $parent);
    }
    move_uploaded_file($f['tmp_name'], DATA_DIR . "/raw/$id.jpg");
    return public_item(item($id));
}

function back_of(int $id, int $parent): void
{
    if ($id === $parent) fail('An item cannot be its own back');
    $p = item($parent);
    if ($p['parent_id'] !== null) fail('That item is itself a back side');
    if ((int)q('SELECT COUNT(*) FROM items WHERE parent_id = ?', [$id])->fetchColumn()) fail('This item already has a back side');
    // one back per item: an older back becomes a normal item again
    q('UPDATE items SET parent_id = NULL WHERE parent_id = ? AND id != ?', [$parent, $id]);
    $set = ['parent_id' => $parent, 'updated_at' => time()];
    // it was ironed as if it were a front: redo it as a back (with the front's category)
    $it = item($id);
    if ($it['mode'] === 'clean' && (int)$it['img'] && $it['status'] !== 'processing')
        $set += ['status' => 'queued', 'job' => 1, 'error' => '', 'kind' => is_file(DATA_DIR . "/raw/$id.jpg") ? 'new' : 'redo'];
    update_item($id, $set);
}

function save_item(int $id, array $in): void
{
    item($id);
    $set = [];
    foreach (TEXT_FIELDS as $k => $max) if (array_key_exists($k, $in)) $set[$k] = mb_substr(trim((string)$in[$k]), 0, $max);
    if (array_key_exists('category', $in)) $set['category'] = in_array($in['category'], CATEGORIES, true) ? $in['category'] : '';
    foreach (LIST_FIELDS as $k => $_) if (is_array($in[$k] ?? null)) $set[$k] = json_encode(clean_list($k, $in[$k]), JSON_UNESCAPED_UNICODE);
    if (array_key_exists('warmth', $in)) $set['warmth'] = max(0, min(5, (int)$in['warmth']));
    if ($set) update_item($id, $set + ['updated_at' => time()]);
}

function delete_item(int $id): void
{
    item($id);
    foreach (q('SELECT id FROM items WHERE parent_id = ?', [$id])->fetchAll() as $c) delete_files((int)$c['id']);
    q('DELETE FROM items WHERE id = ? OR parent_id = ?', [$id, $id]);
    delete_files($id);
}

function send_webp(string $f): never
{
    if (!is_file($f)) { http_response_code(404); exit; }
    header('Content-Type: image/webp');
    header('Cache-Control: private, max-age=31536000, immutable');
    header('Content-Length: ' . filesize($f));
    readfile($f);
    exit;
}

function send_image(): never
{
    if (($_GET['img'] ?? '') === 'avatar') send_webp(DATA_DIR . '/img/avatar-' . (int)meta('avatar_img', '0') . '.webp');
    if (isset($_GET['render'])) {
        $r = q('SELECT img FROM renders WHERE id = ?', [(int)$_GET['render']])->fetch();
        send_webp($r ? DATA_DIR . '/img/render-' . (int)$_GET['render'] . '-' . (int)$r['img'] . '.webp' : '');
    }
    $id = (int)($_GET['img'] ?? 0);
    $kind = ($_GET['k'] ?? 'cut') === 'photo' ? 'photo' : 'cut';
    $it = q('SELECT img FROM items WHERE id = ?', [$id])->fetch();
    $f = $it ? img_path($id, $kind, (int)$it['img']) : '';
    if (!$f || !is_file($f)) {
        http_response_code(404);
        exit;
    }
    // the URL carries the version, so the browser may keep it for good
    header('Content-Type: ' . ($kind === 'cut' ? 'image/webp' : 'image/jpeg'));
    header('Cache-Control: private, max-age=31536000, immutable');
    header('Content-Length: ' . filesize($f));
    readfile($f);
    exit;
}

// ---------- routing ----------

if (isset($_GET['w'])) worker((string)$_GET['w']);

$action = $_GET['a'] ?? '';
$in = json_decode((string)file_get_contents('php://input'), true) ?: [];

if ($action === 'login') {
    login((string)($in['password'] ?? ''));
    out(['ok' => true]);
}
if (!authed()) {
    if (isset($_GET['img']) || isset($_GET['render'])) { http_response_code(401); exit; }
    fail('Login required', 401);
}
if (isset($_GET['img']) || isset($_GET['render'])) send_image();

$id = (int)($in['id'] ?? $_POST['id'] ?? 0);
switch ($action) {
    case 'state':
        out(state());
    case 'logout':
        q('DELETE FROM tokens WHERE hash = ?', [hash('sha256', (string)$_COOKIE[COOKIE])]);
        set_cookie('', 1);
        out(['ok' => true]);
    case 'upload':
        out(['item' => upload()]);
    case 'save':
        save_item($id, $in['fields'] ?? []);
        if (!empty($in['approve'])) update_item($id, ['status' => 'ready']);
        out(['item' => public_item(item($id))]);
    case 'redo':
        $it = item($id);
        if ($it['status'] === 'processing') fail('Already being processed');
        update_item($id, ['status' => 'queued', 'job' => 1, 'mode' => ($in['mode'] ?? '') === 'cutout' ? 'cutout' : 'clean',
            'hint' => mb_substr(trim((string)($in['hint'] ?? '')), 0, 300), 'error' => '', 'updated_at' => time(),
            'kind' => is_file(DATA_DIR . "/raw/$id.jpg") ? 'new' : 'redo']);
        out(['item' => public_item(item($id))]);
    case 'back_of':
        back_of($id, (int)($in['parent'] ?? 0));
        out(['ok' => true]);
    case 'unlink_back':
        update_item($id, ['parent_id' => null, 'updated_at' => time()]);
        out(['ok' => true]);
    case 'delete':
        delete_item($id);
        out(['ok' => true]);
    case 'outfit_save':
        $items = slot_items((array)($in['items'] ?? []));
        if (!$items) fail('Put something on first');
        $name = mb_substr(trim((string)($in['name'] ?? '')), 0, 60) ?: 'Outfit ' . date('j M');
        $rid = (int)($in['render'] ?? 0) ?: null;
        if (!empty($in['outfit'])) q('UPDATE outfits SET name = ?, items = ?, render_id = ? WHERE id = ?', [$name, json_encode($items), $rid, (int)$in['outfit']]);
        else q('INSERT INTO outfits (name, items, render_id, created_at) VALUES (?, ?, ?, ?)', [$name, json_encode($items), $rid, time()]);
        out(['ok' => true]);
    case 'render':
        $items = slot_items((array)($in['items'] ?? []));
        if (!$items) fail('Pick some clothes first');
        if (meta('avatar_status', 'none') === 'none') fail('Make your Sim first');
        $now = time();
        q('INSERT INTO renders (items, hint, created_at, updated_at) VALUES (?, ?, ?, ?)',
            [json_encode($items), mb_substr(trim((string)($in['hint'] ?? '')), 0, 300), $now, $now]);
        out(['render' => public_render(render_row((int)db()->lastInsertId()))]);
    case 'avatar_upload':
        $files = $_FILES['photos'] ?? null;
        if (!$files || !is_array($files['name'])) fail('No photos');
        if (count($files['name']) > 3) fail('At most 3 photos');
        foreach (glob(DATA_DIR . '/raw/avatar-*.jpg') ?: [] as $f) unlink($f);
        foreach (array_keys($files['name']) as $n)
            save_upload(['error' => $files['error'][$n], 'size' => $files['size'][$n], 'tmp_name' => $files['tmp_name'][$n]], DATA_DIR . '/raw/avatar-' . ($n + 1) . '.jpg');
        set_meta(['avatar_status' => 'queued', 'avatar_error' => '', 'avatar_hint' => mb_substr(trim((string)($_POST['hint'] ?? '')), 0, 300), 'avatar_updated' => time()]);
        out(['avatar' => avatar_state()]);
    case 'avatar_redo':
        if (meta('avatar_status', 'none') === 'none') fail('Upload photos of yourself first');
        set_meta(['avatar_status' => 'queued', 'avatar_error' => '', 'avatar_hint' => mb_substr(trim((string)($in['hint'] ?? '')), 0, 300), 'avatar_updated' => time()]);
        out(['avatar' => avatar_state()]);
    case 'outfit_delete':
        q('DELETE FROM outfits WHERE id = ?', [(int)($in['outfit'] ?? 0)]);
        out(['ok' => true]);
}
fail('Unknown action', 404);
