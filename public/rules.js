// Luật cờ dùng chung cho trình duyệt (public/index.html) và máy chủ (server.js). chess.js xử lý luật.
import { Chess } from 'chess.js';

export const FILES = 'abcdefgh';
export const COLOR_NAME = { w: 'Trắng', b: 'Đen' };
export const other = color => color === 'w' ? 'b' : 'w';
export const PIECE_VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

// Lớp này chỉ gắn ID cố định cho quân và gom các kết thúc ván.
export class Rules {
  constructor() {
    this.chess = new Chess();
    this.nextId = 1;
    this.load();
  }

  load(fen) {
    const chess = new Chess();
    if (fen) chess.load(fen);               // ném lỗi nếu FEN sai, ván cũ giữ nguyên
    this.chess = chess;
    this.moves = [];                        // { san, color, number }
    this.anchor = { fen: chess.fen(), moves: [] };  // từ nước ăn quân/đi Tốt gần nhất, gửi cho bot
    this.captured = { w: [], b: [] };       // quân mà mỗi bên đã ăn
    this.positions = new Map();             // thế cờ -> số lần xuất hiện
    this.#record();
    this.pieces = new Map();                // id -> { id, color, type, square }
    this.bySquare = new Map();              // ô -> id
    for (const row of chess.board()) {
      for (const p of row) {
        if (!p) continue;
        const id = this.nextId++;
        this.pieces.set(id, { id, color: p.color, type: p.type, square: p.square });
        this.bySquare.set(p.square, id);
      }
    }
  }

  get turn() { return this.chess.turn(); }
  pieceAt(sq) { const id = this.bySquare.get(sq); return id ? this.pieces.get(id) : null; }
  movesFrom(sq) { return this.chess.moves({ square: sq, verbose: true }); }

  // input: chuỗi SAN hoặc { from, to, promotion }. Trả về sự kiện hoặc null nếu sai luật.
  apply(input) {
    let m;
    try { m = this.chess.move(input); } catch { return null; }
    const id = this.bySquare.get(m.from);
    const event = { move: m, id, capturedId: null, capturedSquare: null, rook: null };
    this.moves.push({ san: m.san, color: m.color, number: Number(m.before.split(' ')[5]) });
    this.#record();
    if (this.halfmoves === 0) this.anchor = { fen: this.chess.fen(), moves: [] };
    else this.anchor.moves.push({ from: m.from, to: m.to, promotion: m.promotion });
    if (m.captured) this.captured[m.color].push(m.captured);

    if (m.captured) {
      // bắt tốt qua đường: quân bị ăn cùng cột với ô đến, cùng hàng với ô đi
      event.capturedSquare = m.flags.includes('e') ? m.to[0] + m.from[1] : m.to;
      event.capturedId = this.bySquare.get(event.capturedSquare);
      this.bySquare.delete(event.capturedSquare);
      this.pieces.delete(event.capturedId);
    }
    this.#relocate(id, m.from, m.to);

    const castleK = m.flags.includes('k'), castleQ = m.flags.includes('q');
    if (castleK || castleQ) {
      const rank = m.from[1];
      const from = (castleK ? 'h' : 'a') + rank;
      const to = (castleK ? 'f' : 'd') + rank;
      const rookId = this.bySquare.get(from);
      this.#relocate(rookId, from, to);
      event.rook = { id: rookId, from, to };
    }
    if (m.promotion) this.pieces.get(id).type = m.promotion;  // giữ nguyên ID
    const king = this.chess.findPiece({ type: 'k', color: this.turn })[0];
    event.king = king;
    event.kingId = this.bySquare.get(king);
    event.checkers = this.chess.isCheck() ? this.chess.attackers(king, m.color) : [];
    event.mate = this.chess.isCheckmate();
    const taken = new Set(this.bySquare.keys());
    event.occupied = square => taken.has(square);
    return event;
  }

  #relocate(id, from, to) {
    this.bySquare.delete(from);
    this.bySquare.set(to, id);
    this.pieces.get(id).square = to;
  }

  // Khóa thế cờ theo FIDE: vị trí quân, bên đi, quyền nhập thành, ô bắt tốt qua đường (nếu bắt được).
  #positionKey() { return this.chess.fen().split(' ').slice(0, 4).join(' '); }
  #record() { const k = this.#positionKey(); this.positions.set(k, (this.positions.get(k) || 0) + 1); }

  get repetitions() { return this.positions.get(this.#positionKey()) || 0; }
  get halfmoves() { return Number(this.chess.fen().split(' ')[4]); }

  // Kết thúc tự động. winner = null nghĩa là hòa.
  outcome() {
    const c = this.chess;
    if (c.isCheckmate()) return { winner: other(c.turn()), reason: 'Chiếu hết' };
    if (c.isStalemate()) return { winner: null, reason: 'Hết nước đi' };
    if (c.isInsufficientMaterial()) return { winner: null, reason: 'Không đủ lực chiếu hết' };
    if (this.repetitions >= 5) return { winner: null, reason: 'Lặp lại thế cờ 5 lần' };
    if (this.halfmoves >= 150) return { winner: null, reason: 'Luật 75 nước' };
    return null;
  }

  // Hòa theo yêu cầu (lặp 3 lần, 50 nước)
  claimableDraw() {
    if (this.repetitions >= 3) return 'Lặp lại thế cờ 3 lần';
    if (this.halfmoves >= 100) return 'Luật 50 nước';
    return null;
  }

  canStillMate(color) {
    const mine = [], theirs = [];
    for (const p of this.pieces.values()) if (p.type !== 'k') (p.color === color ? mine : theirs).push(p.type);
    if (!mine.length) return false;
    return !(mine.length === 1 && 'nb'.includes(mine[0]) && !theirs.length);
  }

  timeoutOutcome(loser) {
    const winner = other(loser);
    return this.canStillMate(winner)
      ? { winner, reason: `${COLOR_NAME[loser]} hết giờ` }
      : { winner: null, reason: `${COLOR_NAME[loser]} hết giờ, nhưng ${COLOR_NAME[winner]} không đủ lực chiếu hết` };
  }
}
