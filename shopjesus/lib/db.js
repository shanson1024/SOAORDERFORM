const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'shop.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  design_text TEXT NOT NULL DEFAULT '',
  image TEXT,
  featured INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS variants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  color TEXT NOT NULL,
  color_hex TEXT NOT NULL DEFAULT '#111111',
  size TEXT NOT NULL,
  stock INTEGER NOT NULL DEFAULT 0,
  UNIQUE (product_id, color, size)
);
CREATE TABLE IF NOT EXISTS product_images (
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  color TEXT NOT NULL,
  image TEXT NOT NULL,
  PRIMARY KEY (product_id, color)
);
CREATE TABLE IF NOT EXISTS seeded (slug TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS data_updates (id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT UNIQUE,
  token TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','paid','shipped','cancelled','refunded')),
  email TEXT,
  name TEXT,
  address TEXT,
  subtotal_cents INTEGER NOT NULL DEFAULT 0,
  shipping_cents INTEGER NOT NULL DEFAULT 0,
  tax_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  stripe_session_id TEXT,
  stripe_payment_intent TEXT,
  tracking_number TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT,
  shipped_at TEXT
);
CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  variant_id INTEGER,
  product_name TEXT NOT NULL,
  color TEXT NOT NULL,
  size TEXT NOT NULL,
  unit_price_cents INTEGER NOT NULL,
  quantity INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, created_at);
`);

const SIZES = ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL'];
const BLACK = '#151515';
const WHITE = '#f4f4f2';

// Starting catalog: [name, category, price, featured, description, black photo, white photo].
// Every item comes in Black and White unless it lists its own colors as an 8th entry. Edit everything in the admin afterwards.
// Each item is added once (tracked in the seeded table), so new entries here reach an existing store
// without bringing back anything that was later renamed or hidden in the admin.
function seed() {
  const items = [
    ['ShopJesus Logo Tee', 'tshirts', 1999, 1,
      'Classic crew neck tee with the ShopJesus.com logo printed big across the chest.', 'tee-black', 'tee-white'],
    ['Jesus Is My Homeboy Tee', 'tshirts', 1999, 1,
      'Crew neck tee with a bold brush-script "Jesus Is My Homeboy" print.', 'homeboy-tee-black', null],
    ['Jesus Was A Gym Rat Tee', 'tshirts', 1999, 1,
      'Crew neck tee with a varsity-style "Jesus Was A Gym Rat" print, barbell and crown of thorns.', 'gym-rat-tee-black', null],
    ['Jesus Red Box Tee', 'tshirts', 1999, 1,
      'Relaxed-fit heavyweight tee with JESUS in white on a bold red box, and a small cross at the hem.', 'jesus-box-tee-black', null],
    ['Jesus Brush Cross Tee', 'tshirts', 1999, 1,
      'Relaxed-fit heavyweight tee with JESUS across a large brushed cross.', 'jesus-cross-tee-black', null],
    ['Jesus Hem Print Tee', 'tshirts', 1999, 0,
      'Relaxed-fit heavyweight tee with a small chest cross and oversized JESUS lettering across the hem.', 'jesus-hem-tee-black', null],
    ['Jesus Changes Everything Tee', 'tshirts', 1999, 1,
      'Crew neck tee with JESUS over a red brushed cross and "Changes Everything" beneath.', 'changes-everything-tee-black', null],
    ['The Way The Truth The Life Tee', 'tshirts', 1999, 1,
      'Crew neck tee with JESUS in bold block letters over "The Way. The Truth. The Life." John 14:6.', null, 'way-truth-life-tee-white'],
    ['Jesus All Day Everyday Tee', 'tshirts', 1999, 1,
      'Crew neck tee with Jesus in handwritten script over "All Day Everyday".', 'all-day-everyday-tee-black', null],
    ['Jesus Higher Purpose Tee', 'tshirts', 1999, 0,
      'Crew neck tee with a clean, wide-set JESUS, "Higher Purpose" and a small red cross.', 'higher-purpose-tee-black', null],
    ['Pray Trust Wait Tee', 'tshirts', 1999, 1,
      'Crew neck tee with a bold stacked print: Pray. Trust. Wait. Jesus.', null, 'pray-trust-wait-tee-white'],
    ['Jesus Flag Tee', 'tshirts', 1999, 1,
      'Crew neck tee with a distressed American flag, brushed cross and JESUS running down the stripes.', 'jesus-flag-tee-black', null],
    ['Jesus King of Kings Tee', 'tshirts', 1999, 1,
      'Crew neck tee with a crown over JESUS and "King of Kings" in bold black print.', null, null,
      [['Red', '#c8102e', 'king-of-kings-tee-red'], ['White', WHITE, null]]],
    ['Jesus I Am Enough Tee', 'tshirts', 1999, 0,
      'Crew neck tee with a minimal, wide-set JESUS over "I Am Enough" and a red underline.', null, 'i-am-enough-tee-white'],
    ['Jesus Still Moves Tee', 'tshirts', 1999, 1,
      'Crew neck tee with a brushed JESUS, red slash, "Still Moves" and a small red cross.', 'still-moves-tee-black', null],
    ['Jesus Greater Than Yesterday Tee', 'tshirts', 1999, 0,
      'Crew neck tee with a mountain-scene JESUS over "Greater Than Yesterday" and a red underline.', null, 'greater-than-yesterday-tee-white'],
    ['Jesus Everything Tee', 'tshirts', 1999, 0,
      'Crew neck tee with a boxed, wide-set JESUS over "Everything" and a red underline.', 'jesus-everything-tee-black', null],
    ['Chosen Tee', 'tshirts', 1999, 1,
      'Crew neck tee with a distressed CHOSEN print, red brush stroke and cross. 1 Peter 2:9.', 'chosen-tee-black', null],
    ['Premium Twill Cross Tee', 'tshirts', 4999, 1,
      'High-quality heavyweight tee with a large stitched twill cross on the chest.', 'cross-tee-black', 'cross-tee-white'],
    ['Jesus Saves Camo Tee', 'tshirts', 1999, 1,
      'Woodland camo crew neck tee with a bold JESUS SAVES print.', null, null,
      [['Camo', '#6b6b45', 'jesus-saves-tee-camo']]],
    ['Jesus Saves Military Green Tee', 'tshirts', 1999, 1,
      'Military green crew neck tee with a bold JESUS SAVES print.', null, null,
      [['Military Green', '#5c6434', 'jesus-saves-tee-green']]],
    ['The King Is Returning Tee', 'tshirts', 1999, 1,
      'Creme crew neck tee with a handwritten "The King is returning" print. Revelation 1:7.', null, null,
      [['Creme', '#f0e6d0', 'king-tee-cream']]],
    ['Treat People Like Jesus Died For Them Tee', 'tshirts', 1999, 1,
      'Crew neck tee with a bold modern print: Treat people like Jesus died for them. Romans 5:8.', 'treat-people-tee-black', 'treat-people-tee-white'],
    ['Jesus Loves You Tee', 'tshirts', 1999, 1,
      'Crew neck tee with block-letter JESUS and "loves you" in red script. John 3:16.', 'jesus-loves-you-tee-black', 'jesus-loves-you-tee-white'],
    ['He Wants To Do The Same For You Tee', 'tshirts', 1999, 1,
      'Crew neck tee with a bold modern print: Jesus... He wants to do the same for you.', 'same-for-you-tee-black', 'same-for-you-tee-white'],
    ['He Wants To Do The Same For You Long Sleeve Tee', 'tshirts', 2499, 0,
      'Long sleeve crew neck tee with a bold modern print: Jesus... He wants to do the same for you.', 'same-for-you-long-sleeve-black', 'same-for-you-long-sleeve-white'],
    ['Build The Church Tee', 'tshirts', 1999, 1,
      'Crew neck tee with a bold modern BUILD THE CHURCH print. Matthew 16:18.', 'build-the-church-tee-black', 'build-the-church-tee-white'],
    ['Build The Church Long Sleeve Tee', 'tshirts', 2499, 0,
      'Long sleeve crew neck tee with a bold modern BUILD THE CHURCH print. Matthew 16:18.', 'build-the-church-long-sleeve-black', 'build-the-church-long-sleeve-white'],
    ['Jesus Won The Heisman Tee', 'tshirts', 1999, 1,
      'Crew neck tee with a bold modern print: Jesus won the Heisman.', 'jesus-won-the-heisman-tee-black', 'jesus-won-the-heisman-tee-white'],
    ['Jesus Won The Heisman Long Sleeve Tee', 'tshirts', 2499, 0,
      'Long sleeve crew neck tee with a bold modern print: Jesus won the Heisman.', 'jesus-won-the-heisman-long-sleeve-black', 'jesus-won-the-heisman-long-sleeve-white'],
    ['So Will I Premium Tee', 'tshirts', 4999, 1,
      'High-end heavyweight creme tee with a hand-cut style print: If the stars were made to worship, so will I.', null, null,
      [['Creme', '#f0e6d0', 'so-will-i-tee']]],
    ['So Will I Premium Long Sleeve Tee', 'tshirts', 5999, 0,
      'High-end heavyweight creme long sleeve tee with a hand-cut style print: If the stars were made to worship, so will I.', null, null,
      [['Creme', '#f0e6d0', 'so-will-i-long-sleeve']]],
    ['Gods Timing Not Mine Tee', 'tshirts', 1999, 1,
      'Crew neck tee with a bold modern print: God\u2019s timing, not mine. God\u2019s will, not mine. God\u2019s plan, not mine. God\u2019s glory, not mine.', 'gods-timing-not-mine-tee-black', 'gods-timing-not-mine-tee-white'],
    ['Gods Timing Is Never Off Tee', 'tshirts', 1999, 1,
      'Crew neck tee with a bold modern print: God\u2019s timing is never off. Trust Him in all things.', 'gods-timing-never-off-tee-black', 'gods-timing-never-off-tee-white'],
    ['Gratitude Tee', 'tshirts', 1999, 1,
      'Crew neck tee with a modern prayer print: Father, thank You for today. For the joys, the lessons, and the unseen blessings You have given me. 1 Thessalonians 5:18.', 'gratitude-tee-black', 'gratitude-tee-white'],
    ['Protection Tee', 'tshirts', 1999, 1,
      'Crew neck tee with a modern prayer print: Heavenly Father, watch over my home and my family. Let Your presence be our shield. Psalm 91:4.', 'protection-tee-black', 'protection-tee-white'],
    ['Guidance Tee', 'tshirts', 1999, 0,
      'Crew neck tee with a modern prayer print: God, help me make the right choices. Show me what to do next. Proverbs 3:5-6.', 'guidance-tee-black', 'guidance-tee-white'],
    ['Peace Tee', 'tshirts', 1999, 1,
      'Crew neck tee with a modern prayer print: Lord, quiet my heart, ease my burdens, and fill me with hope for tomorrow. Philippians 4:6-7.', 'peace-tee-black', 'peace-tee-white'],
    ['In My Prayers You Listen Tee', 'tshirts', 1999, 0,
      'Crew neck tee with a modern prayer print: In my prayers, You listen; in my silence, You speak. In my believing, You work. In Your mercy, I find strength. In Your light, I find clarity. In Your Word, I find the path.', 'in-you-tee-black', 'in-you-tee-white'],
    ['Unashamed Tee', 'tshirts', 1999, 1,
      'Relaxed-fit heavyweight tee with Shop Jesus on the chest and UNASHAMED. across the hem. Romans 1:16.', 'unashamed-tee-black', null],
    ['Unashamed Back Print Tee', 'tshirts', 1999, 0,
      'Relaxed-fit heavyweight tee with a large arched UNASHAMED. print across the back. Romans 1:16.', 'unashamed-back-tee-black', null],
    ['ShopJesus Logo Hoodie', 'hoodies', 2999, 1,
      'Pullover fleece hoodie with front pouch pocket, drawstring hood and a large ShopJesus.com logo.', 'hoodie-black', 'hoodie-white'],
    ['Embroidered Cross Hoodie', 'hoodies', 7999, 1,
      'High-quality heavyweight pullover hoodie with a large stitched twill cross on the chest and front pouch pocket.', 'cross-hoodie-black', 'cross-hoodie-white'],
    ['Jesus Saves Camo Hoodie', 'hoodies', 2999, 1,
      'Woodland camo pullover hoodie with front pouch pocket and a bold JESUS SAVES print.', null, null,
      [['Camo', '#6b6b45', 'jesus-saves-hoodie-camo']]],
    ['Jesus Saves Military Green Hoodie', 'hoodies', 2999, 1,
      'Military green pullover hoodie with front pouch pocket and a bold JESUS SAVES print.', null, null,
      [['Military Green', '#5c6434', 'jesus-saves-hoodie-green']]],
    ['The King Is Returning Hoodie', 'hoodies', 2999, 1,
      'Creme pullover hoodie with front pouch pocket and a handwritten "The King is returning" print. Revelation 1:7.', null, null,
      [['Creme', '#f0e6d0', 'king-hoodie-cream']]],
    ['Treat People Like Jesus Died For Them Hoodie', 'hoodies', 2999, 1,
      'Pullover fleece hoodie with front pouch pocket and a bold modern print: Treat people like Jesus died for them. Romans 5:8.', 'treat-people-hoodie-black', 'treat-people-hoodie-white'],
    ['Jesus Loves You Hoodie', 'hoodies', 2999, 1,
      'Pullover fleece hoodie with front pouch pocket, block-letter JESUS and "loves you" in red script. John 3:16.', 'jesus-loves-you-hoodie-black', 'jesus-loves-you-hoodie-white'],
    ['So Will I Premium Hoodie', 'hoodies', 7999, 1,
      'High-end heavyweight creme pullover hoodie with a hand-cut style print: If the stars were made to worship, so will I.', null, null,
      [['Creme', '#f0e6d0', 'so-will-i-hoodie']]],
    ['Jesus Is My Homeboy Hoodie', 'hoodies', 2999, 1,
      'Pullover fleece hoodie with front pouch pocket and a bold "Jesus Is My Homeboy" print.', 'homeboy-hoodie-black', null],
    ['Jesus Was A Gym Rat Hoodie', 'hoodies', 2999, 0,
      'Pullover fleece hoodie with front pouch pocket and a varsity-style "Jesus Was A Gym Rat" print.', 'gym-rat-hoodie-black', null],
    ['ShopJesus Logo Hat', 'hats', 2499, 1,
      'Structured cap with raised embroidered ShopJesus.com logo, red under-brim trim and adjustable fit.', 'hat-black', 'hat-white'],
    // Cross hats are listed separately per color.
    ['3D Cross Hat - Black', 'hats', 2999, 1,
      'Black structured cap with a raised 3D embroidered cross on the front, red under-brim trim and adjustable fit.', null, null,
      [['Black', BLACK, 'cross-hat-black']]],
    ['3D Cross Hat - White', 'hats', 2999, 1,
      'White structured cap with a raised 3D embroidered cross on the front, red under-brim trim and adjustable fit.', null, null,
      [['White', WHITE, 'cross-hat-white']]],
    ['3D Red Cross Hat - Black', 'hats', 2999, 1,
      'Black structured cap with a raised 3D embroidered cross in red, red under-brim trim and adjustable fit.', null, null,
      [['Black', BLACK, 'red-cross-hat-black']]],
    ['3D Red Cross Hat - White', 'hats', 2999, 1,
      'White structured cap with a raised 3D embroidered cross in red, red under-brim trim and adjustable fit.', null, null,
      [['White', WHITE, 'red-cross-hat-white']]],
    ['3D Three Crosses Hat - Black', 'hats', 2999, 0,
      'Black structured cap with three raised 3D embroidered crosses, red under-brim trim and adjustable fit.', null, null,
      [['Black', BLACK, 'three-crosses-hat-black']]],
    ['3D Three Crosses Hat - White', 'hats', 2999, 0,
      'White structured cap with three raised 3D embroidered crosses, red under-brim trim and adjustable fit.', null, null,
      [['White', WHITE, 'three-crosses-hat-white']]],
    ['3D Two-Tone Cross Hat - Black', 'hats', 2999, 0,
      'Black structured cap with a raised 3D embroidered cross outlined in red, red under-brim trim and adjustable fit.', null, null,
      [['Black', BLACK, 'two-tone-cross-hat-black']]],
    ['3D Two-Tone Cross Hat - White', 'hats', 2999, 0,
      'White structured cap with a raised 3D embroidered cross outlined in red, red under-brim trim and adjustable fit.', null, null,
      [['White', WHITE, 'two-tone-cross-hat-white']]],
    ['3D Cross Flat Bill Hat - Black', 'hats', 2999, 0,
      'Black structured flat bill snapback with a raised 3D embroidered cross and red under-brim trim.', null, null,
      [['Black', BLACK, 'flat-bill-cross-hat-black']]],
    ['3D Cross Flat Bill Hat - White', 'hats', 2999, 0,
      'White structured flat bill snapback with a raised 3D embroidered cross and red under-brim trim.', null, null,
      [['White', WHITE, 'flat-bill-cross-hat-white']]],
    ['3D Cross Beanie - Black', 'hats', 2999, 0,
      'Black rib-knit cuffed stocking hat with a raised 3D embroidered cross on the cuff.', null, null,
      [['Black', BLACK, 'cross-beanie-black']]],
    ['3D Cross Beanie - White', 'hats', 2999, 0,
      'White rib-knit cuffed stocking hat with a raised 3D embroidered cross on the cuff.', null, null,
      [['White', WHITE, 'cross-beanie-white']]],
    ['3D Cross Visor - Black', 'hats', 2999, 0,
      'Black adjustable visor with a raised 3D embroidered cross and red under-brim trim.', null, null,
      [['Black', BLACK, 'cross-visor-black']]],
    ['3D Cross Visor - White', 'hats', 2999, 0,
      'White adjustable visor with a raised 3D embroidered cross and red under-brim trim.', null, null,
      [['White', WHITE, 'cross-visor-white']]],
    ['ShopJesus Classic Polo', 'polos', 2999, 1,
      'Breathable three-button polo with the ShopJesus.com logo embroidered on the left chest.', 'polo-black', null],
    ['ShopJesus Red Trim Polo', 'polos', 2999, 0,
      'Three-button polo with red collar trim and the ShopJesus.com logo embroidered on the left chest.', 'polo-red-trim-black', null],
    ['Saved Polo', 'polos', 2999, 1,
      'Three-button polo with "Saved" embroidered on the left chest in raised varsity lettering.', 'saved-polo-black', null],
    ['Faith Polo', 'polos', 2999, 1,
      'Three-button polo with "Faith" embroidered on the left chest.', 'faith-polo-black', null],
    ['ShopJesus Two-Pocket Work Shirt', 'buttondowns', 3999, 1,
      'Short-sleeve button-up work shirt with two flap chest pockets and embroidered ShopJesus.com logo.', 'work-shirt-black', null],
    ['Long Sleeve Cross Work Shirt', 'buttondowns', 5999, 1,
      'Long sleeve button-up work shirt with two flap chest pockets and a raised embroidered cross on the left chest.', null, null,
      [['Black', BLACK, 'long-sleeve-work-shirt-white-cross']]],
    ['Long Sleeve Red Cross Work Shirt', 'buttondowns', 5999, 0,
      'Long sleeve button-up work shirt with two flap chest pockets and a raised embroidered red cross on the left chest.', null, null,
      [['Black', BLACK, 'long-sleeve-work-shirt-red-cross']]],
    ['Long Sleeve Cross Oxford', 'buttondowns', 5999, 1,
      'Long sleeve button-down collar shirt with chest pocket and a raised embroidered cross on the left chest.', null, null,
      [['Black', BLACK, 'long-sleeve-oxford-white-cross']]],
    ['Long Sleeve Red Cross Oxford', 'buttondowns', 5999, 0,
      'Long sleeve button-down collar shirt with chest pocket and a raised embroidered red cross on the left chest.', null, null,
      [['Black', BLACK, 'long-sleeve-oxford-red-cross']]],
    ['ShopJesus Oxford Button-Down', 'buttondowns', 3999, 0,
      'Short-sleeve button-down collar shirt with chest pocket and embroidered ShopJesus.com logo.', 'oxford-black', null],
  ];
  const insP = db.prepare('INSERT INTO products (slug,name,description,category,price_cents,featured) VALUES (?,?,?,?,?,?)');
  const insV = db.prepare('INSERT INTO variants (product_id,color,color_hex,size,stock) VALUES (?,?,?,?,?)');
  const wasSeeded = db.prepare('SELECT 1 FROM seeded WHERE slug = ?');
  const markSeeded = db.prepare('INSERT OR IGNORE INTO seeded (slug) VALUES (?)');
  const exists = db.prepare('SELECT 1 FROM products WHERE slug = ?');
  const insI = db.prepare('INSERT INTO product_images (product_id,color,image) VALUES (?,?,?)');
  db.transaction(() => {
    for (const [name, cat, price, featured, desc, blackImg, whiteImg, customColors] of items) {
      const slug = slugify(name);
      if (wasSeeded.get(slug)) continue;
      markSeeded.run(slug);
      if (exists.get(slug)) continue;
      const { lastInsertRowid: pid } = insP.run(slug, name, desc, cat, price, featured);
      for (const [color, hex, img] of customColors || [['Black', BLACK, blackImg], ['White', WHITE, whiteImg]]) {
        if (img) insI.run(pid, color, `/img/products/${img}.jpg`);
        for (const size of cat === 'hats' ? ['One Size'] : SIZES) insV.run(pid, color, hex, size, 25);
      }
    }
  })();
}

function slugify(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'product';
}

function newToken() {
  return crypto.randomBytes(18).toString('base64url');
}

seed();

// One-time changes to a store that is already live. Each runs once, tracked in data_updates.
const DATA_UPDATES = {
  'flat-bill-beanie-visor-2499': () => db.prepare(`UPDATE products SET price_cents = 2499
    WHERE slug LIKE '3d-cross-flat-bill-hat-%' OR slug LIKE '3d-cross-beanie-%' OR slug LIKE '3d-cross-visor-%'`).run(),
  // The four combined cross-hat listings were replaced by one listing per color (no orders existed yet).
  'cross-hats-split-by-color': () => db.prepare(`DELETE FROM products
    WHERE slug IN ('3d-cross-hat','3d-red-cross-hat','3d-three-crosses-hat','3d-two-tone-cross-hat')
      AND NOT EXISTS (SELECT 1 FROM order_items oi JOIN variants v ON v.id = oi.variant_id WHERE v.product_id = products.id)`).run(),
  'cross-hats-2999': () => db.prepare(`UPDATE products SET price_cents = 2999
    WHERE slug IN ('3d-cross-hat','3d-red-cross-hat','3d-three-crosses-hat','3d-two-tone-cross-hat')`).run(),
  'cross-hoodie-premium': () => db.prepare(`UPDATE products SET name = 'Premium Twill Cross Hoodie', price_cents = 7999,
      description = 'High-quality heavyweight pullover hoodie with a large stitched twill cross on the chest and front pouch pocket.'
    WHERE slug = 'embroidered-cross-hoodie'`).run(),
  // Must stay last: corrects the 24.99 update above on stores that already applied it.
  'flat-bill-beanie-visor-2999': () => db.prepare(`UPDATE products SET price_cents = 2999
    WHERE slug LIKE '3d-cross-flat-bill-hat-%' OR slug LIKE '3d-cross-beanie-%' OR slug LIKE '3d-cross-visor-%'`).run(),
  'cross-button-downs-5999': () => db.prepare(`UPDATE products SET price_cents = 5999
    WHERE slug IN ('long-sleeve-cross-work-shirt','long-sleeve-red-cross-work-shirt','long-sleeve-cross-oxford','long-sleeve-red-cross-oxford')`).run(),
};
for (const [id, run] of Object.entries(DATA_UPDATES)) {
  if (db.prepare('SELECT 1 FROM data_updates WHERE id = ?').get(id)) continue;
  db.transaction(() => { run(); db.prepare('INSERT INTO data_updates (id) VALUES (?)').run(id); })();
}

module.exports = { db, slugify, newToken, DATA_DIR, UPLOAD_DIR, SIZES };
