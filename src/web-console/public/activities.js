// Plan2Code Web Console - the list of activities: the games the Activities window can open.
//
// The source of truth for which games exist. The window (screens/activities.js)
// knows only this list; each game is its own module under activities/, loaded
// with import() the first time it is opened, and answers the same calls:
// create({ canvas, tone, hum, onScore }) returning start, pause, resume, key, tick
// and resize, plus score and state (scripts/test-web-console-activities.mjs
// checks every listed game against it). create() is also handed best(), the
// saved best, and memo, a number kept between sessions; a game may ignore
// both. hum(id, name, level, pitch) keeps a held sound going (an engine)
// for as long as the game calls it each frame; a game may ignore it, and
// one made in a test may be handed none. key(name, repeat) is handed true as its second argument for a key
// repeat, which a game may ignore. Three parts are optional: pointer(type,
// x, y) for a game played by mouse, release(name) for a game that acts on a
// key held down (handed the same names as key() when the key is let go), and
// lowerIsBetter on the module's export for a game whose best is its lowest
// round. A game with lives (a `lives` on its round) must also answer
// cheat(on): the window's endless-lives code turns it on for the round
// (`round.infinite`, no life ever taken, the lives pill showing livesText(
// Infinity)) and off when the person leaves the game. A game may also
// answer stageSelect(): the window's stage code (Ghoul Rush's) opens a
// practice round on its stage select. Each entry's blurb is the line its card shows on the picker, which
// draws every card without loading a game. `about` (how it works, two short
// sentences at most) and `controls` ({ keys, label }, keys out of left,
// right, up, down, space and mouse) make the how-to card over a waiting
// board and the legend in the bottom bar; a key the game does not use is
// left out. A game with `courses` (Mini
// golf) opens on a dashboard of them instead of straight onto its board,
// keeps a best per course, and answers the course parts of the contract:
// courses and preview(canvas, id, w, h) on its export, setCourse(id) and
// course on the game. A game with music sets `music` to its starting
// music volume, 0 to 100, which the window's Music slider changes and keeps
// per game. Adding a game is one file and one line here. No DOM access and no imports: the page and `node --test` both
// import this file.

const entry = (id, title, blurb, more = {}) => Object.freeze({ id, title, blurb, module: `activities/${id}.js`, ...more });

const keys = (...list) => Object.freeze(list.map(([k, label]) => Object.freeze({ keys: Object.freeze(k), label })));

export const ACTIVITIES = Object.freeze([
  entry("snake", "Snake", "Eat, grow and dodge. Every level brings something new.", {
    music: 70,
    about: "Every few bites starts a new level, with bosses along the way. Do not crash into a wall or yourself.",
    controls: keys([["left", "right", "up", "down"], "Turn"]) }),
  entry("golf", "Mini golf", "Six themed 18-hole courses, from Pirate Cove to Cosmic Glow.", {
    courses: Object.freeze(["pirate", "cave", "dino", "candy", "space", "frost"]),
    about: "Press once to start the power meter, again to putt. Sink each ball in as few strokes as you can.",
    controls: keys([["left", "right"], "Aim"], [["space"], "Swing, hold to fast-forward"], [["mouse"], "Aim and swing"]) }),
  entry("trails", "Light Trails", "Box your rivals in with your trail. Last rider moving wins.", {
    music: 70,
    about: "A crash costs one of five lives. Clear a heat to move on to a tougher arena.",
    controls: keys([["left", "right", "up", "down"], "Turn"], [["space"], "Boost"]) }),
  entry("bugs", "Bug Hunt", "Squash waves of bugs before they dive at you, then beat the boss.", {
    about: "Grab the power-ups and watch for a boss every few waves. You have three lives.",
    controls: keys([["left", "right", "up", "down"], "Move"], [["space"], "Hold to fire"]) }),
  entry("drive", "Sunset Drive", "Race the clock down the open road, and pick your road at every fork.", {
    music: 70,
    about: "Reach each checkpoint before the clock runs out. Richer roads are worth more points.",
    controls: keys([["left", "right"], "Steer"], [["up"], "Gas"], [["down"], "Brake"], [["space"], "Nitro or power-up"]) }),
  entry("stack", "Stack Deploy", "Drop each block right on top. One button, how high can you go?", {
    about: "Whatever hangs over gets sliced off, and a full miss ends the round.",
    controls: keys([["up", "space", "mouse"], "Drop"]) }),
  entry("bumper", "Bumper Ring", "Knock your rivals off the ring. Last car on wins.", {
    about: "The ring shrinks as the heat goes on. You have three lives.",
    controls: keys([["left", "right", "up", "down"], "Drive"], [["space"], "Dash"]) }),
  entry("rapids", "Rapids Run", "Blast up the winding river, grab charge before you run dry, smash every dam.", {
    about: "Grab charge before your battery runs flat, and dodge the banks and foes. You have three lives.",
    controls: keys([["left", "right"], "Steer"], [["up"], "Faster"], [["down"], "Slower"], [["space"], "Hold to fire"]) }),
  entry("fuse", "Hot Potato", "Pass the bomb before it blows. Last one standing wins.", {
    about: "Touch a rival to pass the bomb on. You have three lives.",
    controls: keys([["left", "right", "up", "down"], "Run"], [["space"], "Dash"]) }),
  entry("hop", "Crossing Rush", "Hop through traffic and rivers. Race your rivals to the top.", {
    about: "Cars, trains and water send you back. Finish ahead to reach the next zone (second will do early on); you have three lives.",
    controls: keys([["left", "right", "up", "down"], "Hop"], [["space"], "Use pickup"]) }),
  entry("bounce", "Bounce Road", "Toy-car mayhem: jump, stomp, fire rockets and beat five bosses. No two runs alike.", {
    music: 70,
    about: "Water, holes and crashes cost one of three lives. Stomp rivals and chain bounces for points.",
    controls: keys([["left", "right"], "Steer"], [["up"], "Drive"], [["down"], "Brake"], [["space"], "Jump, twice for gadget"]) }),
  entry("ghoul", "Ghoul Rush", "Run and gun through a pitch-dark haunted house. Keep moving.", {
    music: 65, module: "activities/ghoul-rush/ghoul.js",
    about: "Fight room by room through the house, grab what you find, and watch your lives.",
    controls: keys([["left", "right"], "Run"], [["up"], "Jump"], [["down"], "Duck or drop"], [["space"], "Hold to fire, tap twice for weapon"], [["mouse"], "Aim and fire in the dark ride"]) }),
  entry("flock", "Flock Dash", "Lead your flock through the sunset sky. Dodge everything, keep the line.", {
    music: 70,
    about: "A snag scatters the birds behind it, and a hit to your leader costs one of three lives.",
    controls: keys([["up"], "Climb"], [["down"], "Dive"], [["left", "right"], "Ease back or ahead"]) }),
]);

const cap = (word) => word[0].toUpperCase() + word.slice(1);

// The looks.json key that holds a game's best score: activityBestSnake for
// snake, and for a game with courses, one per course: activityBestGolfPirate.
// Built the way soundKey() builds the per-sound switches, so every key stays
// flat (cleanLooks() drops nested objects).
export const bestKey = (id, course) => "activityBest" + cap(id) + (course ? cap(course) : "");

// Every best-score key a listed game keeps.
export const bestKeys = (entry) => (entry.courses ? entry.courses.map((c) => bestKey(entry.id, c)) : [bestKey(entry.id)]);

// The looks.json key that holds a game's memo: one whole number the game may
// keep between sessions (Snake keeps its tally of surprises found as bits).
// Handed to create() as memo { get, set }; a game that has no use for it
// leaves it at 0.
export const memoKey = (id) => "activityMemo" + cap(id);

// The looks.json key that holds when a game was last picked, in epoch
// milliseconds: activityPlayedSnake. Set on pick (screens/activities.js
// pick()), never by a score; 0 means never picked.
export const playedKey = (id) => "activityPlayed" + cap(id);

// Splits the game list into the games the person has played and the ones not
// played yet, for the picker's rows. Returns { played, unplayed }, arrays of
// the `list` entries themselves. A game is played when it has a played time,
// is the last pick, or has a best score on any course. `unplayed` is always
// A to Z. `order` "az" sorts `played` A to Z; anything else (the default
// "recent") sorts it newest pick first, the last pick ahead of games with no
// time, ties A to Z. Keys for games not in `list` are ignored.
export function orderGames(list, looks, order) {
  const byTitle = (a, b) => a.title.localeCompare(b.title);
  const timeOf = (e) => {
    const n = Number(looks[playedKey(e.id)]);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const isPlayed = (e) => timeOf(e) > 0 || e.id === looks.lastActivity || bestKeys(e).some((key) => looks[key] > 0);
  const played = list.filter(isPlayed);
  const unplayed = list.filter((e) => !isPlayed(e)).sort(byTitle);
  if (order === "az") return { played: played.sort(byTitle), unplayed };
  played.sort((a, b) => {
    const ta = timeOf(a);
    const tb = timeOf(b);
    if (ta !== tb) return tb - ta;
    if (ta === 0) {
      const la = a.id === looks.lastActivity;
      const lb = b.id === looks.lastActivity;
      if (la !== lb) return la ? -1 : 1;
    }
    return byTitle(a, b);
  });
  return { played, unplayed };
}

// The looks.json key that holds a game's music volume, 0 to 100:
// activityMusicDrive. Only a game whose entry sets `music` has one.
export const musicKey = (id) => "activityMusic" + cap(id);

// A game's music volume as a share, 0 to 1: the saved one, or its entry's
// default when none is saved or the saved one is not a number.
export function musicLevel(entry, saved) {
  if (!entry || entry.music === undefined) return 0;
  const n = typeof saved === "number" ? saved : NaN;
  return (Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : entry.music) / 100;
}
