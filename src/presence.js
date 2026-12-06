// Decides when the bot should be in the Discord voice channel.
//
// Pure logic with injected join/leave callbacks, so it is testable without Discord.
//
//   mode 'always'     join at start(), never leave (original behaviour)
//   mode 'on-demand'  join when told to (node link connected) or when audio
//                     shows up; leave after a grace period once told to (node
//                     link disconnected), or after a long stretch of silence
//                     (safety net for a missed disconnect, e.g. Asterisk restart)

export class Presence {
  /**
   * @param {object} o
   * @param {'always'|'on-demand'} [o.mode]
   * @param {() => any} o.join            idempotent; may return a promise
   * @param {() => any} o.leave           idempotent
   * @param {() => boolean} [o.isBusy]    true while a transmission is in progress
   * @param {number} [o.graceMs]          wait this long after a leave request
   * @param {number} [o.idleMs]           leave after this long with no join request or audio
   * @param {(m: string) => void} [o.log]
   */
  constructor({ mode = 'always', join, leave, isBusy = () => false, graceMs = 15_000, idleMs = 30 * 60_000, log = () => {} }) {
    this.mode = mode;
    this._join = join;
    this._leave = leave;
    this.isBusy = isBusy;
    this.graceMs = graceMs;
    this.idleMs = idleMs;
    this.log = log;
    this.wanted = false;
    this.graceTimer = null;
    this.idleTimer = null;
  }

  start() {
    if (this.mode === 'always') this._doJoin('always-on mode');
  }

  /** A link to the node came up (control message). Cancels a pending leave. */
  requestJoin(why = 'link connected') {
    clearTimeout(this.graceTimer);
    this.graceTimer = null;
    this._armIdle();
    this._doJoin(why);
  }

  /** A link went away (control message). Leaves after the grace period unless busy. */
  requestLeave(why = 'link disconnected') {
    if (this.mode === 'always') return;
    if (!this.wanted) return;
    clearTimeout(this.graceTimer);
    this.log(`leave requested (${why}); leaving in ${Math.round(this.graceMs / 1000)}s unless audio is in progress`);
    this.graceTimer = setTimeout(() => this._tryLeave(), this.graceMs);
  }

  /** Audio arrived from the node. Joins if we are not in the channel. Does not cancel a pending leave. */
  noteAudio() {
    if (this.mode === 'always') return;
    this._armIdle();
    if (!this.wanted) this._doJoin('audio arrived');
  }

  status() {
    return { mode: this.mode, wanted: this.wanted, leavePending: !!this.graceTimer };
  }

  close() {
    clearTimeout(this.graceTimer);
    clearTimeout(this.idleTimer);
  }

  _doJoin(why) {
    if (!this.wanted) this.log(`joining Discord (${why})`);
    this.wanted = true;
    Promise.resolve()
      .then(() => this._join())
      .catch((e) => this.log(`join failed: ${e?.message || e}`));
  }

  _tryLeave() {
    this.graceTimer = null;
    if (this.isBusy()) {
      this.graceTimer = setTimeout(() => this._tryLeave(), 5_000); // let the transmission finish
      return;
    }
    this._leaveNow('link disconnected');
  }

  _armIdle() {
    if (this.mode === 'always') return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.isBusy()) return this._armIdle();
      if (this.wanted) this._leaveNow(`idle for ${Math.round(this.idleMs / 60_000)} min`);
    }, this.idleMs);
  }

  _leaveNow(why) {
    clearTimeout(this.idleTimer);
    clearTimeout(this.graceTimer);
    this.graceTimer = null;
    if (!this.wanted) return;
    this.wanted = false;
    this.log(`leaving Discord (${why})`);
    Promise.resolve()
      .then(() => this._leave())
      .catch((e) => this.log(`leave failed: ${e?.message || e}`));
  }
}