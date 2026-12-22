"""Play a chess game."""

import io
import time

import chess
import chess.pgn
import json
from src.prompts import (
    SYSTEM_PROMPT,
    build_user_prompt,
    RetryReason,
    build_retry_message,
)
from src.gcp import write_file_to_gcs, write_json_to_gcs
from src.logger import log


class ChessGame:
    """Single chess game between two players."""

    def __init__(self, white_player, black_player, max_moves=500, pgn_dir="games"):
        """Initialize a new chess game."""
        self.white_player = white_player
        self.black_player = black_player
        self.max_moves = max_moves
        self.pgn_dir = pgn_dir
        self.game_id = None

        # Initialize game state
        self.board = chess.Board()
        self.game = chess.pgn.Game()
        self.node = self.game

        # Set up PGN headers
        self.game.headers["Event"] = "LLM Chess Arena"
        self.game.headers["Site"] = "Local"
        self.game.headers["White"] = self.white_player.name()
        self.game.headers["Black"] = self.black_player.name()
        self.game.headers["Date"] = time.strftime("%Y.%m.%d")

        self.is_over = False

        # Game data to be saved as JSON
        self.moves_log = []

        # Track game statistics
        self.white_time = 0.0
        self.black_time = 0.0
        self.white_cost = 0.0
        self.black_cost = 0.0

    def extract_move_from_response(self, response):
        """Extract the move from the response.

        Returns:
            dict: Either {"move": chess.Move or "resign", "rationale": string, "reasoning": string} for success
                or {"error": RetryReason} for failure
        """
        if not response:
            return {"error": RetryReason.EMPTY_RESPONSE}
        try:
            parsed_response = json.loads(response)
        except json.JSONDecodeError:
            log.warning(f"Error parsing response: {response}")
            return {"error": RetryReason.INVALID_JSON}

        if "analysis" not in parsed_response:
            log.warning(f"Missing 'analysis' key in response: {parsed_response}")
            return {"error": RetryReason.MISSING_ANALYSIS_KEY}
        if "breakdown" not in parsed_response:
            log.warning(f"Missing 'breakdown' key in response: {parsed_response}")
            return {"error": RetryReason.MISSING_BREAKDOWN_KEY}
        if "choice" not in parsed_response:
            log.warning(f"Missing 'choice' key in response: {parsed_response}")
            return {"error": RetryReason.MISSING_CHOICE_KEY}

        try:
            move_str = parsed_response["choice"].strip()
            rationale = parsed_response.get("breakdown", "No rationale provided.")
            reasoning = parsed_response.get("analysis", "No reasoning provided.")
            if move_str == "resign":
                return {
                    "move": move_str,
                    "rationale": rationale,
                    "reasoning": reasoning,
                }
            return {
                "move": chess.Move.from_uci(move_str),
                "move_uci": move_str,
                "rationale": rationale,
                "reasoning": reasoning,
            }
        except ValueError:
            log.warning(f"Error parsing UCI move: {move_str}")
            return {"error": RetryReason.INVALID_UCI_FORMAT, "attempted": move_str}

    def terminate_game(self, result, termination_reason):
        """Set game result and termination reason."""
        self.game.headers["Result"] = result
        self.game.headers["Termination"] = termination_reason

    def resign(self, player_color, reason):
        """Handle player resignation."""
        if player_color == chess.WHITE:
            self.terminate_game("0-1", reason)
        else:
            self.terminate_game("1-0", reason)

    def get_player_move(self, player, max_retries=2, max_empty_retries=3):
        """Get a move from the specified player with retry logic.

        Empty responses do not count against max_retries, but are capped by
        max_empty_retries to avoid infinite loops.
        """

        # Build a fresh conversation for this move
        messages = [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": build_user_prompt(self.board)},
        ]

        attempts = 0
        empty_attempts = 0
        total_cost = 0.0
        total_latency = 0.0

        while attempts <= max_retries:
            log.debug(
                f"Attempt {attempts + 1}/{1 + max_retries} for {player.name()}..."
            )
            try:
                response_data = player.chat(messages)
            except RuntimeError as e:  # authentication error = stop immediately
                return {
                    "error": RetryReason.AUTHENTICATION_FAILED,
                    "rationale": str(e),
                    "reasoning": "",
                    "cost": total_cost,
                    "latency": total_latency,
                }

            # Handle case where chat returns None (empty response, free retry)
            if not response_data:
                error_reason = RetryReason.EMPTY_RESPONSE
                log.warning(
                    f"⚠️ Empty response from {player.name()} - Waiting 2 seconds..."
                )
                time.sleep(2)
                empty_attempts += 1
                if empty_attempts > max_empty_retries:
                    return {
                        "error": error_reason,
                        "cost": total_cost,
                        "latency": total_latency,
                    }
                continue

            completion = response_data.get("completion")
            cost = response_data.get("cost", 0)
            latency = response_data.get("latency", 0)
            # Accumulate totals across attempts
            total_cost += cost
            total_latency += latency
            if completion:
                messages.append({"role": "assistant", "content": completion})
            else:
                log.warning(f"⚠️ Empty response from {player.name()}")
                error_reason = RetryReason.EMPTY_RESPONSE
                empty_attempts += 1
                if empty_attempts > max_empty_retries:
                    return {
                        "error": error_reason,
                        "cost": total_cost,
                        "latency": total_latency,
                    }
                continue

            # Extract the move from the response
            result = self.extract_move_from_response(completion)
            if "move" in result:
                move = result["move"]
                # Check if the piece belongs to the right player
                if isinstance(move, chess.Move):
                    piece = self.board.piece_at(move.from_square)
                    if piece and piece.color != self.board.turn:
                        error_reason = RetryReason.ILLEGAL_MOVE_WRONG_PIECE
                        attempted = result.get("move_uci")
                    else:
                        error_reason = RetryReason.ILLEGAL_MOVE
                # Check if move is legal
                if move == "resign":
                    return {
                        "move": move,
                        "rationale": result.get("rationale"),
                        "reasoning": result.get("reasoning"),
                        "cost": total_cost,
                        "latency": total_latency,
                    }

                if move in self.board.legal_moves:
                    # Check for fivefold repetition
                    self.board.push(move)
                    is_fivefold = self.board.is_fivefold_repetition()
                    self.board.pop()

                    if is_fivefold:
                        error_reason = RetryReason.FIVEFOLD_REPETITION
                        attempted = result.get("move_uci")
                    else:
                        return {
                            "move": move,
                            "rationale": result.get("rationale"),
                            "reasoning": result.get("reasoning"),
                            "cost": total_cost,
                            "latency": total_latency,
                        }
                else:
                    error_reason = RetryReason.ILLEGAL_MOVE
                    attempted = result.get("move_uci")
            else:
                error_reason = result["error"]
                attempted = result.get("attempted")
            log.warning(f"⚠️ Error on this move: {error_reason}")

            # Count this as a real attempt (non-empty response but invalid)
            attempts += 1

            # Add error reason to the conversation
            messages.append(
                {
                    "role": "user",
                    "content": build_retry_message(
                        error_reason, attempted, is_in_check=self.board.is_check()
                    )
                    + "\n\n"
                    + "As a reminder, here is the current situation:"
                    + build_user_prompt(self.board),
                }
            )

        # All attempts failed
        return {"error": error_reason, "cost": total_cost, "latency": total_latency}

    def determine_game_result(self):
        """Determine the final result if the game ended naturally."""
        if self.board.is_game_over(claim_draw=True):
            result = self.board.result(claim_draw=True)
            self.game.headers["Result"] = result
            if self.board.is_checkmate():
                self.game.headers["Termination"] = "checkmate"
            elif self.board.is_stalemate():
                self.game.headers["Termination"] = "stalemate"
            elif self.board.is_insufficient_material():
                self.game.headers["Termination"] = "insufficient material"
            elif self.board.can_claim_threefold_repetition():
                self.game.headers["Termination"] = "threefold repetition"
            elif self.board.can_claim_fifty_moves():
                self.game.headers["Termination"] = "fifty-move rule"
            else:
                self.game.headers["Termination"] = "draw"
                # Log extra context to help diagnose unexpected draws
                log.info(
                    f"Game ended. result={self.game.headers['Result']}, termination={self.game.headers['Termination']}, "
                    f"fullmove={self.board.fullmove_number}, halfmove={self.board.halfmove_clock}, "
                    f"fen={self.board.fen()}"
                )
        else:
            # Game ended due to move limit
            self.game.headers["Result"] = "1/2-1/2"
            self.game.headers["Termination"] = "exceeded moves limit"
            log.info(
                f"Game ended without is_game_over. Assuming move limit. fullmove={self.board.fullmove_number}, max_moves={self.max_moves}, fen={self.board.fen()}"
            )

    def save_game(self):
        """Save game to PGN and JSON."""
        timestamp = time.time_ns()
        safe_white = self.white_player.name().replace("/", "-")
        safe_black = self.black_player.name().replace("/", "-")
        base_filename = f"{timestamp}_{safe_white}_vs_{safe_black}"

        # Save PGN
        pgn_filename = f"{base_filename}.pgn"
        pgn_blob_name = f"{self.pgn_dir}/{pgn_filename}"
        pgn_io = io.StringIO()
        exporter = chess.pgn.FileExporter(pgn_io)
        self.game.accept(exporter)
        pgn_text = pgn_io.getvalue()
        write_file_to_gcs(
            pgn_blob_name, pgn_text, content_type="application/x-chess-pgn",
            metadata={
                key: self.game.headers[key]
                for key in ("White", "Black", "Result", "Termination")
                if key in self.game.headers
            },
        )

        # Save JSON data
        game_data = {
            "white_player": self.white_player.name(),
            "black_player": self.black_player.name(),
            "result": self.game.headers.get("Result"),
            "termination": self.game.headers.get("Termination"),
            "moves": self.moves_log,
            "stats": {
                "white_time": self.white_time,
                "black_time": self.black_time,
                "white_cost": self.white_cost,
                "black_cost": self.black_cost,
                "total_moves": len(self.board.move_stack),
            },
            "fen": self.board.fen(),
            "is_over": True,
        }
        json_filename = f"{base_filename}.json"
        json_blob_name = f"{self.pgn_dir}/{json_filename}"
        write_json_to_gcs(json_blob_name, game_data)

        # Save a stable copy under games/<game_id>.json for sharing
        try:
            if self.game_id:
                stable_blob = f"games/{self.game_id}.json"
                write_json_to_gcs(stable_blob, game_data)
        except Exception as e:
            log.error(f"Error saving game {self.game_id}: {e}")

    def get_current_player(self):
        """Return the player whose turn it is."""
        return (
            self.white_player if self.board.turn == chess.WHITE else self.black_player
        )

    def play_next_move(self, max_retries=2):
        """Play one move and return the result.

        Returns a dictionary with move info, or None if game is over.
        """
        if (
            self.is_over
            or self.board.is_game_over(claim_draw=True)
            or self.board.fullmove_number > self.max_moves
        ):
            self.is_over = True
            if "Result" not in self.game.headers:
                self.determine_game_result()
            self.save_game()
            return None

        player = self.get_current_player()
        mover_color = "white" if self.board.turn == chess.WHITE else "black"
        result = self.get_player_move(player, max_retries)

        if "error" in result:
            # Count the time and cost spent on all attempts for this failed move
            fail_cost = result.get("cost", 0)
            fail_latency = result.get("latency", 0)
            if self.board.turn == chess.WHITE:
                self.white_time += fail_latency
                self.white_cost += fail_cost
            else:
                self.black_time += fail_latency
                self.black_cost += fail_cost
            # Add a final move entry to moves_log so UI can show Disqualified as a move
            disq_entry = {
                "player": player.name(),
                "color": "White" if self.board.turn == chess.WHITE else "Black",
                "move_number": self.board.fullmove_number,
                "fen_before": self.board.fen(),
                "reasoning": result.get("reasoning", ""),
                "rationale": result.get("rationale", result["error"].value),
                "cost": fail_cost,
                "latency": fail_latency,
                "move": "Disqualified",
            }
            self.moves_log.append(disq_entry)

            self.resign(self.board.turn, result["error"].value)
            self.is_over = True
            self.save_game()
            return {
                "status": "error",
                "message": "Player failed to move.",
                "move_san": "resign",
                "fen": self.board.fen(),
                "is_over": True,
                "result": self.game.headers.get("Result"),
                "color": mover_color,
                "rationale": result.get("rationale", result["error"].value),
                "reasoning": result.get("reasoning", ""),
                "cost": fail_cost,
                "latency": fail_latency,
                "move_number": self.board.fullmove_number,
            }

        # Extract all data from the result
        move = result["move"]
        rationale = result.get("rationale", "No rationale provided.")
        reasoning = result.get("reasoning", "No reasoning provided.")
        cost = result.get("cost", 0)
        latency = result.get("latency", 0)

        # Log move data for JSON export
        move_log_entry = {
            "player": player.name(),
            "color": "White" if self.board.turn == chess.WHITE else "Black",
            "move_number": self.board.fullmove_number,
            "fen_before": self.board.fen(),
            "reasoning": reasoning,
            "rationale": rationale,
            "cost": cost,
            "latency": latency,
        }
        if isinstance(move, chess.Move):
            move_log_entry["move"] = {"uci": move.uci(), "san": self.board.san(move)}
        else:
            move_log_entry["move"] = move
        self.moves_log.append(move_log_entry)

        # Track statistics for the current move, regardless of what the move is
        if self.board.turn == chess.WHITE:
            self.white_time += latency
            self.white_cost += cost
        else:
            self.black_time += latency
            self.black_cost += cost

        if move == "resign":
            self.resign(self.board.turn, "Resigned")
            self.is_over = True
            self.save_game()
            return {
                "status": "resigned",
                "move_san": "resign",
                "fen": self.board.fen(),
                "is_over": self.is_over,
                "result": self.game.headers.get("Result"),
                "color": mover_color,
                "rationale": rationale,
                "reasoning": reasoning,
                "cost": cost,
                "latency": latency,
                "move_number": self.board.fullmove_number,
            }

        # If it is a standard move, we can make it
        san_move = self.board.san(move)
        move_number = self.board.fullmove_number
        self.board.push(move)
        self.node = self.node.add_variation(move)

        # Check for game over condition after the move
        if self.board.is_game_over(claim_draw=True):
            self.is_over = True
            self.determine_game_result()
            self.save_game()

        return {
            "status": "success",
            "move_san": san_move,
            "move_uci": move.uci(),
            "fen": self.board.fen(),
            "is_over": self.is_over,
            "result": self.game.headers.get("Result"),
            "color": mover_color,
            "rationale": rationale,
            "reasoning": reasoning,
            "cost": cost,
            "latency": latency,
            "move_number": move_number,
        }

    def play(self, max_retries=2):
        """Play the complete game and return the result and statistics."""
        while not self.is_over:
            move_result = self.play_next_move(max_retries)
            if move_result is None:  # Game ended
                break

        # Calculate moves: total moves divided by 2, white gets the extra if odd
        total_moves = len(self.board.move_stack)
        white_moves = (total_moves + 1) // 2  # White moves first, so gets extra if odd
        black_moves = total_moves // 2

        # Print and save results
        log.info(f"Game result: {self.game.headers['Result']}")
        log.info(f"Termination reason: {self.game.headers['Termination']}")
        log.debug(
            f"Game stats: W({white_moves}m, {self.white_time:.1f}s, ${self.white_cost:.4f}) vs B({black_moves}m, {self.black_time:.1f}s, ${self.black_cost:.4f})"
        )

        return {
            "result": self.game.headers["Result"],
            "white_moves": white_moves,
            "black_moves": black_moves,
            "white_time": self.white_time,
            "black_time": self.black_time,
            "white_cost": self.white_cost,
            "black_cost": self.black_cost,
        }
