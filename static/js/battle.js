document.addEventListener('DOMContentLoaded', () => {
    const form = document.getElementById('start-game-form');
    const startButton = document.getElementById('start-battle-btn');
    const startButtonMobile = document.getElementById('start-battle-btn-mobile');
    const winnerContainer = document.getElementById('winner-container');
    const winnerText = document.getElementById('winner-text');
    const winnerReason = document.getElementById('winner-reason');
    let gameId = null;
    let isGameRunning = false;
    let spectatorMode = false;
    let isGameFinished = false;

    let whiteTime = 0;
    let blackTime = 0;
    let whiteCost = 0;
    let blackCost = 0;
    let turn = 'white';
    let moveRetryCount = 0;
    let whiteDisplayName = '';
    let blackDisplayName = '';
    let isOffline = !navigator.onLine;
    let eventSource = null;

    // Stockfish evaluation (minimal integration)
    let sfWorker = null;
    let sfReady = false;
    const EVAL_DEPTH = 12; // increase for higher precision (slower)
    const EVAL_MAX_CP = 1000; // centipawn cap for bar mapping
    let lastSideToMove = 'w';
    let lastEvaluatedFEN = '';
    let evalTimer = null;

    function initStockfish() {
        function attachListeners(workerLike) {
            if (!workerLike) return;
            workerLike.onmessage = function(e) {
                const msg = (e && e.data) ? String(e.data) : '';
                if (!msg) return;
                if (msg.indexOf('uciok') !== -1) {
                    sfReady = true;
                    try { workerLike.postMessage('setoption name Threads value 1'); } catch (err) {}
                    return;
                }
                if (msg.startsWith('info ') && msg.indexOf('score ') !== -1) {
                    const s = parseScoreFromInfo(msg);
                    if (!s) return;
                    let cp;
                    if (s.kind === 'cp') cp = s.value;
                    else if (s.kind === 'mate') {
                        // Treat mate 0 as a loss for the side to move (already checkmated)
                        const sign = s.value > 0 ? 1 : -1;
                        cp = (s.value === 0 ? -1 : sign) * EVAL_MAX_CP;
                    }
                    else return;
                    const whiteCp = (lastSideToMove === 'w') ? cp : -cp;
                    const p = cpToWhitePercent(whiteCp);
                    setEvalBar(p);
                }
            };
            try { workerLike.postMessage('uci'); } catch (e) {}
        }

        try {
            sfWorker = new Worker('/static/js/stockfish.js');
            sfWorker.onerror = function(err) {
                try { sfWorker.terminate(); } catch (e2) {}
                sfWorker = null;
                loadCdnInline();
            };
            attachListeners(sfWorker);
            return;
        } catch (e) {
            console.warn('Worker failed, trying inline Stockfish()', e);
        }

        function loadCdnInline() {
            try {
                if (!window.Stockfish) {
                    const s = document.createElement('script');
                    s.src = 'https://cdn.jsdelivr.net/npm/stockfish@16/stockfish.js';
                    s.onload = function() {
                        try {
                            sfWorker = window.Stockfish();
                            attachListeners(sfWorker);
                        } catch (err) {
                            console.error('Inline Stockfish() failed:', err);
                        }
                    };
                    s.onerror = function() {
                        console.error('Failed to load Stockfish from CDN');
                    };
                    document.head.appendChild(s);
                } else {
                    sfWorker = window.Stockfish();
                    attachListeners(sfWorker);
                }
            } catch (e) {
                console.error('Stockfish init failed:', e);
            }
        }

        // Fallback: load script from CDN and use window.Stockfish()
        loadCdnInline();
    }

    function parseScoreFromInfo(line) {
        try {
            const parts = line.split(' ');
            const i = parts.indexOf('score');
            if (i === -1 || i + 2 >= parts.length) return null;
            const t = parts[i + 1];
            const v = parseInt(parts[i + 2], 10);
            if (t === 'cp' && !isNaN(v)) return { kind: 'cp', value: v };
            if (t === 'mate' && !isNaN(v)) return { kind: 'mate', value: v };
            return null;
        } catch (e) { return null; }
    }

    function evaluateFEN(fen) {
        if (!sfWorker || !sfReady) return;
        lastSideToMove = (fen.split(' ')[1] || 'w');
        try {
            sfWorker.postMessage('position fen ' + fen);
            sfWorker.postMessage('go depth ' + EVAL_DEPTH);
        } catch (e) {}
    }

    function scheduleEvaluation(fen) {
        if (!fen || fen === lastEvaluatedFEN) return;
        lastEvaluatedFEN = fen;
        if (evalTimer) {
            clearTimeout(evalTimer);
            evalTimer = null;
        }
        evalTimer = setTimeout(function() {
            evaluateFEN(fen);
        }, 250);
    }

    // --- Move navigation state ---
    let fenHistory = [];
    let currentFenIndex = -1;

    function getStartFEN() {
        return 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    }

    function setDisplayedFen(fen) {
        try { updateBoard(fen); } catch (e) {}
        try { scheduleEvaluation(fen); } catch (e) {}
        try { highlightFromFEN(fen); } catch (e) {}
    }

    function updateNavUI() {
        const prevBtn = document.getElementById('nav-prev');
        const nextBtn = document.getElementById('nav-next');
        const prevBtnMobile = document.getElementById('nav-prev-mobile');
        const nextBtnMobile = document.getElementById('nav-next-mobile');
        const canGoPrev = currentFenIndex > 0;
        const canGoNext = currentFenIndex >= 0 && currentFenIndex < fenHistory.length - 1;
        if (prevBtn) prevBtn.disabled = !canGoPrev;
        if (nextBtn) nextBtn.disabled = !canGoNext;
        if (prevBtnMobile) prevBtnMobile.disabled = !canGoPrev;
        if (nextBtnMobile) nextBtnMobile.disabled = !canGoNext;
    }

    function setDisplayedFenByIndex(idx) {
        if (!fenHistory.length) return;
        const clamped = Math.max(0, Math.min(fenHistory.length - 1, idx));
        currentFenIndex = clamped;
        setDisplayedFen(fenHistory[currentFenIndex]);
        updateNavUI();
    }

    function ensureFenHistoryFromState(state) {
        try {
            // If we only have the initial FEN, rebuild from server-provided moves so early moves are accessible
            if (fenHistory.length > 1) return;
            const moves = Array.isArray(state && state.moves) ? state.moves : [];
            const list = [];
            if (moves.length > 0) {
                for (let i = 0; i < moves.length; i++) {
                    const fenb = (moves[i] && moves[i].fen_before) ? String(moves[i].fen_before) : '';
                    if (fenb && (list.length === 0 || list[list.length - 1] !== fenb)) list.push(fenb);
                }
            }
            const current = String(state && state.fen ? state.fen : '');
            if (current && (list.length === 0 || list[list.length - 1] !== current)) list.push(current);
            if (list.length === 0) list.push(getStartFEN());
            fenHistory = list.slice();
            currentFenIndex = fenHistory.length - 1;
            setDisplayedFen(fenHistory[currentFenIndex]);
            updateNavUI();
        } catch (e) {}
    }

    function cpToWhitePercent(cp) {
        const capped = Math.max(-EVAL_MAX_CP, Math.min(EVAL_MAX_CP, cp));
        return 50 + (capped / (2 * EVAL_MAX_CP)) * 100;
    }

    function setEvalBar(whitePercent) {
        const w = document.getElementById('eval-white');
        const b = document.getElementById('eval-black');
        if (!w || !b) return;
        const p = Math.max(0, Math.min(100, whitePercent));
        w.style.width = p + '%';
        b.style.width = (100 - p) + '%';
        w.style.transition = 'width 1s linear';
        b.style.transition = 'width 1s linear';
    }

		function resetForNewGame() {
			if (eventSource) {
				try { eventSource.close(); } catch (e) {}
				eventSource = null;
			}
			whiteTime = 0;
			blackTime = 0;
			whiteCost = 0;
			blackCost = 0;
			turn = 'white';
			moveRetryCount = 0;

			const whiteTimeEl = document.getElementById('white-time');
			const blackTimeEl = document.getElementById('black-time');
			const whiteCostEl = document.getElementById('white-cost');
			const blackCostEl = document.getElementById('black-cost');
			if (whiteTimeEl) whiteTimeEl.textContent = '0.00s';
			if (blackTimeEl) blackTimeEl.textContent = '0.00s';
			if (whiteCostEl) whiteCostEl.textContent = '$0.0000';
			if (blackCostEl) blackCostEl.textContent = '$0.0000';

			const whitePanel = document.getElementById('white-panel');
			const blackPanel = document.getElementById('black-panel');
			if (whitePanel) whitePanel.classList.remove('ring-2', 'ring-green-500', 'shadow-lg');
			if (blackPanel) blackPanel.classList.remove('ring-2', 'ring-green-500', 'shadow-lg');

			winnerContainer.style.display = 'none';
			winnerText.textContent = '';
			winnerReason.textContent = '';
			
			// Also reset mobile winner container
			const winnerContainerMobile = document.getElementById('winner-container-mobile');
			const winnerTextMobile = document.getElementById('winner-text-mobile');
			const winnerReasonMobile = document.getElementById('winner-reason-mobile');
			if (winnerContainerMobile) winnerContainerMobile.style.display = 'none';
			if (winnerTextMobile) winnerTextMobile.textContent = '';
			if (winnerReasonMobile) winnerReasonMobile.textContent = '';

			// Reset move history placeholders
			const whiteMoves = document.getElementById('white-moves');
			const blackMoves = document.getElementById('black-moves');
			if (whiteMoves) whiteMoves.innerHTML = '<p class="text-gray-400 dark:text-gray-500 italic h-full flex items-center justify-center">Waiting for game to start...</p>';
			if (blackMoves) blackMoves.innerHTML = '<p class="text-gray-400 dark:text-gray-500 italic h-full flex items-center justify-center">Waiting for game to start...</p>';

			// Reset board to initial position
			updateBoard('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
			try { scheduleEvaluation('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'); } catch (e) {}
			try { highlightFromFEN('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'); } catch (e) {}
			fenHistory = ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'];
			currentFenIndex = 0;
            isGameFinished = false;
			updateNavUI();
		}

    async function fetchWithRetry(url, options, retries = 3, delay = 500) {
        for (let attempt = 0; attempt <= retries; attempt++) {
            try {
                const resp = await fetch(url, options);
                if (!resp.ok) {
                    throw new Error('HTTP ' + resp.status);
                }
                return resp;
            } catch (err) {
                if (attempt === retries) throw err;
                const backoff = delay * Math.pow(2, attempt);
                await new Promise(r => setTimeout(r, backoff));
            }
        }
    }

    window.addEventListener('offline', () => {
        isOffline = true;
    });
    window.addEventListener('online', () => {
        isOffline = false;
        resyncState();
        if (isGameRunning) playNextMove();
    });

    function applyServerState(state) {
        if (!state) return;
        try {
            ensureFenHistoryFromState(state);
            const newFen = String(state.fen || '');
            if (newFen) {
                const lastFen = fenHistory.length ? fenHistory[fenHistory.length - 1] : '';
                const wasAtEnd = (currentFenIndex === fenHistory.length - 1) || currentFenIndex === -1;
                if (!fenHistory.length) {
                    fenHistory.push(newFen);
                    currentFenIndex = 0;
                } else if (lastFen !== newFen) {
                    fenHistory.push(newFen);
                }
                if (wasAtEnd) {
                    currentFenIndex = fenHistory.length - 1;
                    setDisplayedFen(newFen);
                    updateNavUI();
                } else {
                    updateNavUI();
                }
            }
        } catch (e) {}

        whiteTime = state.white_time || 0;
        blackTime = state.black_time || 0;
        whiteCost = state.white_cost || 0;
        blackCost = state.black_cost || 0;
        // Populate player display names, provider logo, and ELO for spectator links
        try {
            function fillPanelFromModelId(panelColor, modelId) {
                if (!modelId) return;
                const panel = document.getElementById(panelColor + '-panel');
                if (!panel) return;
                const option = document.querySelector('.llm-option[data-llm-id="' + modelId + '"]');
                const nameEl = panel.querySelector('.player-name');
                const infoEl = panel.querySelector('.player-info');
                const avatarEl = panel.querySelector('.player-avatar');
                const inputEl = panel.querySelector('.player-input');
                if (inputEl) inputEl.value = modelId;
                if (option) {
                    const disp = option.dataset.llmName || (modelId.split('/').slice(-1)[0]);
                    const provider = option.dataset.llmProvider || (modelId.split('/')[0] || '');
                    const elo = option.dataset.llmElo ? parseInt(option.dataset.llmElo, 10) : '';
                    if (nameEl) nameEl.textContent = disp;
                    if (infoEl) infoEl.textContent = provider + (elo !== '' ? ' | ' + elo + ' ELO' : '');
                    if (panelColor === 'white') whiteDisplayName = disp; else blackDisplayName = disp;
                    if (avatarEl) {
                        const svgEl = option.querySelector('svg');
                        if (svgEl) {
                            avatarEl.innerHTML = svgEl.outerHTML;
                        } else {
                            const iconWrapper = option.querySelector('.w-6.h-6');
                            avatarEl.innerHTML = iconWrapper ? iconWrapper.innerHTML : '';
                        }
                        avatarEl.classList.remove('bg-gray-200', 'dark:bg-zinc-800', 'border-2', 'border-dashed', 'border-gray-300', 'dark:border-zinc-700');
                    }
                } else {
                    // Fallback to raw id parsing
                    const disp = modelId.split('/').slice(-1)[0];
                    const provider = modelId.split('/')[0] || '';
                    if (nameEl) nameEl.textContent = disp;
                    if (infoEl) infoEl.textContent = provider;
                    if (panelColor === 'white') whiteDisplayName = disp; else blackDisplayName = disp;
                }
            }
            fillPanelFromModelId('white', state.white_model_id);
            fillPanelFromModelId('black', state.black_model_id);
        } catch (e) {}
        const wt = document.getElementById('white-time');
        const bt = document.getElementById('black-time');
        const wc = document.getElementById('white-cost');
        const bc = document.getElementById('black-cost');
        if (wt) wt.textContent = state.white_time == null ? '—' : `${whiteTime.toFixed(2)}s`;
        if (bt) bt.textContent = state.black_time == null ? '—' : `${blackTime.toFixed(2)}s`;
        if (wc) wc.textContent = state.white_cost == null ? '—' : `$${whiteCost.toFixed(4)}`;
        if (bc) bc.textContent = state.black_cost == null ? '—' : `$${blackCost.toFixed(4)}`;

        rebuildMoveHistory(Array.isArray(state.moves) ? state.moves : []);

        if (state.is_over) {
            isGameFinished = true;
            const result = state.result;
            const termination = state.termination || '';
            const whiteName = whiteDisplayName || "White";
            const blackName = blackDisplayName || "Black";

            if (termination === 'No response from the model.' || termination === 'empty response' || /Authentication failed/i.test(termination)) {
                winnerText.innerHTML = `<strong class="text-black dark:text-gray-100">Game canceled.</strong> Match canceled due to no response.`;
                if (winnerReason) winnerReason.textContent = termination;
                winnerContainer.style.display = 'block';
                
                // Also update mobile version
                const winnerTextMobile = document.getElementById('winner-text-mobile');
                const winnerReasonMobile = document.getElementById('winner-reason-mobile');
                const winnerContainerMobile = document.getElementById('winner-container-mobile');
                if (winnerTextMobile) winnerTextMobile.innerHTML = `<strong class="text-black dark:text-gray-100">Game canceled.</strong> Match canceled due to no response.`;
                if (winnerReasonMobile) winnerReasonMobile.textContent = termination;
                if (winnerContainerMobile) winnerContainerMobile.style.display = 'block';
                
                isGameRunning = false;
                startButton.disabled = false;
                if (startButtonMobile) startButtonMobile.disabled = false;
                return;
            }
            if (result === '1-0') {
                winnerText.innerHTML = `<strong class="text-black dark:text-gray-100">Game over!</strong> <span class="text-green-600 dark:text-green-400 font-semibold">${whiteName}</span> <span class="text-black dark:text-gray-100">won against</span> <span class="text-red-600 dark:text-red-400 font-semibold">${blackName}</span>`;
            } else if (result === '0-1') {
                winnerText.innerHTML = `<strong class="text-black dark:text-gray-100">Game over!</strong> <span class="text-green-600 dark:text-green-400 font-semibold">${blackName}</span> <span class="text-black dark:text-gray-100">won against</span> <span class="text-red-600 dark:text-red-400 font-semibold">${whiteName}</span>`;
            } else {
                winnerText.innerHTML = `<strong class="text-black dark:text-gray-100">Game over!</strong> Draw between ${whiteName} and ${blackName}`;
            }
            if (winnerReason) winnerReason.textContent = termination || '';
            winnerContainer.style.display = 'block';
            
            // Also update mobile version
            const winnerTextMobile = document.getElementById('winner-text-mobile');
            const winnerReasonMobile = document.getElementById('winner-reason-mobile');
            const winnerContainerMobile = document.getElementById('winner-container-mobile');
            if (winnerTextMobile) winnerTextMobile.innerHTML = winnerText.innerHTML;
            if (winnerReasonMobile) winnerReasonMobile.textContent = termination || '';
            if (winnerContainerMobile) winnerContainerMobile.style.display = 'block';
            
            isGameRunning = false;
            startButton.disabled = false;
            if (startButtonMobile) startButtonMobile.disabled = false;

            // Lock the eval bar to the winner on checkmate to avoid any flip
            try {
                if (termination === 'checkmate') {
                    if (result === '1-0') setEvalBar(100);
                    else if (result === '0-1') setEvalBar(0);
                }
            } catch (e) {}

            // Close the SSE connection now that the game is over
            if (eventSource) {
                try { eventSource.close(); } catch (e) {}
                eventSource = null;
            }
        }
    }

    function rebuildMoveHistory(moves) {
        const whiteContainer = document.getElementById('white-moves');
        const blackContainer = document.getElementById('black-moves');
        if (!whiteContainer || !blackContainer) return;
        whiteContainer.innerHTML = '';
        blackContainer.innerHTML = '';

        const elementsByColor = { white: [], black: [] };

        function createMoveElement(m) {
            const moveDiv = document.createElement('div');
            const mv = m.move || {};
            let moveText = '';
            if (typeof mv === 'string') {
                moveText = mv;
            } else {
                moveText = (mv.uci || mv.san || '');
            }
            moveDiv.innerHTML = `
                <p class="font-mono text-gray-800 dark:text-gray-200 font-bold">${m.move_number}. ${moveText}</p>
                <p class="text-gray-500 dark:text-gray-400 italic text-xs break-words">${m.rationale || ''}</p>
            `;
            return moveDiv;
        }

        (moves || []).forEach(m => {
            const colorLower = (m.color || '').toString().toLowerCase();
            const key = colorLower === 'white' ? 'white' : (colorLower === 'black' ? 'black' : 'white');
            elementsByColor[key].push(createMoveElement(m));
        });

        // Newest at top, highlight the last move for each color
        ['white', 'black'].forEach(key => {
            const container = key === 'white' ? whiteContainer : blackContainer;
            const list = elementsByColor[key];
            list.forEach(el => container.prepend(el));
            const last = container.querySelector('div');
            if (last) last.classList.add('last-move', 'font-bold');
        });
    }

		form.addEventListener('submit', async (e) => {
        e.preventDefault();

        if (isGameRunning) {
            return;
        }

        const whitePlayer = form.elements.white_player.value;
        const blackPlayer = form.elements.black_player.value;

        // Capture chosen display names for later use
        const whiteNameEl = document.querySelector('#white-panel .player-name');
        const blackNameEl = document.querySelector('#black-panel .player-name');
        whiteDisplayName = whiteNameEl ? whiteNameEl.textContent : '';
        blackDisplayName = blackNameEl ? blackNameEl.textContent : '';

        if (!whitePlayer || !blackPlayer || whitePlayer === blackPlayer) {
            alert('Please select two different opponents.');
            return;
        }

			// Fully reset game state and UI
			resetForNewGame();
        
        startButton.disabled = true;
        if (startButtonMobile) startButtonMobile.disabled = true;
        isGameRunning = true;

        try {
            const response = await fetchWithRetry('/api/start_game', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: (() => {
                    const payload = {
                        white_player: whitePlayer,
                        black_player: blackPlayer
                    };
                    try {
                        const keys = (window.__arenaKeys && window.__arenaKeys.get) ? window.__arenaKeys.get() : { openrouter: '' };
                        const selectedOptions = Array.from(document.querySelectorAll('.player-panel .llm-option')).filter(li => li.dataset && (li.dataset.llmId === whitePlayer || li.dataset.llmId === blackPlayer));
                        const isAnyExpensive = selectedOptions.some(li => li.dataset.expensive === 'true');
                        if (isAnyExpensive) {
                            if (keys.openrouter) payload.openrouter_api_key = keys.openrouter;
                        }
                    } catch (e) {}
                    return JSON.stringify(payload);
                })()
            }, 2, 400);

            const data = await response.json();
            if (data.error) {
                const msg = (data.error || 'Error');
                const hint = /auth|401|unauthor|api key/i.test(msg + ' ' + (data.details || '')) ? '\n\nPlease verify your API keys.' : '';
                alert(msg + hint);
                throw new Error(msg);
            }
            
            gameId = data.game_id;
            const shareUrl = updateUrlWithGame(gameId);
            setButtonToShareMode(shareUrl);
            highlightCurrentPlayer();
            openEventStream();
            playNextMove();

        } catch (error) {
            console.error('Error starting game:', error);
            winnerText.textContent = 'Error starting game. Please try again.';
            winnerText.style.display = 'block';
            startButton.disabled = false;
            if (startButtonMobile) startButtonMobile.disabled = false;
            isGameRunning = false;
        }
    });

    async function playNextMove() {
        if (!gameId || !isGameRunning) return;
        if (isOffline) {
            setTimeout(playNextMove, 1000);
            return;
        }

        try {
            const response = await fetchWithRetry(`/api/play_move/${gameId}`, {
                method: 'POST'
            }, 5, 300);

            const gameData = await response.json();

            if (!gameData) {
                await resyncState();
                if (isGameRunning) setTimeout(playNextMove, 500);
                return;
            }

            if (gameData.error) {
                const msg = gameData.details || gameData.error || 'Unknown error';
                console.error('Game error:', msg);
                const needsKeysMsg = /auth|401|unauthor|api key/i.test(String(msg)) ? ' Please verify your API keys.' : '';
                winnerText.textContent = `Error: ${msg}${needsKeysMsg}`;
                winnerContainer.style.display = 'block';
                isGameRunning = false;
                startButton.disabled = false;
                if (startButtonMobile) startButtonMobile.disabled = false;
                return;
            }

            // Simplify: always resync from authoritative server state
            moveRetryCount = 0;
            await resyncState();
            if (isGameRunning) setTimeout(playNextMove, 500);
        } catch (err) {
            console.error('Network error during move, will retry:', err);
            moveRetryCount += 1;
            const backoff = Math.min(10000, 500 * Math.pow(2, moveRetryCount - 1));
            setTimeout(() => {
                if (isGameRunning) playNextMove();
            }, backoff);
            resyncState();
        }
    }

    function openEventStream() {
        if (!gameId) return;
        try {
            if (eventSource) { try { eventSource.close(); } catch (e) {} }
            eventSource = new EventSource(`/api/stream/${gameId}?ts=${Date.now()}`);
            eventSource.addEventListener('state', (evt) => {
                try {
                    const state = JSON.parse(evt.data);
                    applyServerState(state);
                } catch (e) {}
            });
            eventSource.addEventListener('ping', () => {});
            eventSource.onerror = () => {
                try { eventSource.close(); } catch (e) {}
                eventSource = null;
                // Only reconnect if the game is NOT finished
                if ((isGameRunning || spectatorMode) && !isGameFinished) {
                    setTimeout(openEventStream, 1000);
                }
            };
        } catch (e) {
            // Fallback to polling-only
        }
    }

    async function resyncState() {
        if (!gameId) return;
        try {
            const resp = await fetch(`/api/game/${gameId}?ts=${Date.now()}`, { cache: 'no-store' });
            if (!resp.ok) return;
            const state = await resp.json();
            if (!state) return;
            applyServerState(state);
        } catch (e) {
            // Ignore; we'll retry on the next loop
        }
    }

    function setButtonToShareMode(url) {
        const btns = [startButton, startButtonMobile].filter(Boolean);
        btns.forEach(btn => {
            if (!btn) return;
            btn.dataset.mode = 'share';
            try { btn.disabled = false; } catch (e) {}
            try { btn.type = 'button'; } catch (e) {}
            try {
                btn.classList.remove('bg-green-600', 'hover:bg-green-700');
                btn.classList.add('bg-gray-500', 'hover:bg-gray-600');
            } catch (e) {}
            const label = btn.querySelector('.btn-label');
            if (label) label.textContent = 'Share';
            // Always bind on the button element for full-area clicks
            btn.onclick = function(ev) {
                ev.preventDefault();
                try {
                    navigator.clipboard.writeText(url).then(() => {
                        showCopyToast();
                    }).catch(() => {
                        showCopyToast();
                    });
                } catch (e) {
                    showCopyToast();
                }
            };
            // Ensure inner elements do not steal clicks after first click
            try {
                const inner = btn.querySelectorAll('*');
                inner.forEach(el => { el.style.pointerEvents = 'none'; });
            } catch (e) {}
        });
    }

    function showCopyToast() {
        let el = document.getElementById('copy-toast');
        if (!el) {
            el = document.createElement('div');
            el.id = 'copy-toast';
            el.style.position = 'fixed';
            el.style.bottom = '20px';
            el.style.left = '50%';
            el.style.transform = 'translateX(-50%)';
            el.style.background = 'rgba(17, 24, 39, 0.95)';
            el.style.color = '#e5e7eb';
            el.style.padding = '8px 12px';
            el.style.borderRadius = '10px';
            el.style.fontWeight = '600';
            el.style.fontSize = '13px';
            el.style.boxShadow = '0 10px 25px -5px rgba(0, 0, 0, 0.15), 0 10px 10px -5px rgba(0, 0, 0, 0.08)';
            el.style.backdropFilter = 'blur(6px)';
            el.style.border = '1px solid rgba(255, 255, 255, 0.08)';
            el.style.zIndex = '9999';
            el.style.transition = 'all 0.25s ease-in-out';
            el.style.maxWidth = '260px';
            el.style.textAlign = 'center';
            el.style.pointerEvents = 'none';
            el.innerHTML = `
                <div style="display:flex;align-items:center;gap:8px;justify-content:center;">
                    <svg style="width:16px;height:16px;flex-shrink:0;" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
                        <path fill-rule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clip-rule="evenodd"/>
                    </svg>
                    <span>Link copied!</span>
                </div>
            `;
            document.body.appendChild(el);
        }
        el.style.opacity = '1';
        el.style.transform = 'translateX(-50%) translateY(0px)';
        setTimeout(() => {
            el.style.opacity = '0';
            el.style.transform = 'translateX(-50%) translateY(8px)';
        }, 1400);
    }

    function readQueryParam(name) {
        const params = new URLSearchParams(window.location.search);
        return params.get(name);
    }

    function updateUrlWithGame(game) {
        if (!game) return;
        const url = new URL(window.location.href);
        url.searchParams.set('game', game);
        window.history.replaceState({}, '', url.toString());
        return url.toString();
    }

    function highlightCurrentPlayer() {
        if (turn === 'white') {
            document.getElementById('white-panel').classList.add('ring-2', 'ring-green-500', 'shadow-lg');
            document.getElementById('black-panel').classList.remove('ring-2', 'ring-green-500', 'shadow-lg');
        } else {
            document.getElementById('black-panel').classList.add('ring-2', 'ring-green-500', 'shadow-lg');
            document.getElementById('white-panel').classList.remove('ring-2', 'ring-green-500', 'shadow-lg');
        }
    }

    function highlightFromFEN(fen) {
        try {
            const parts = (fen || '').split(' ');
            const side = parts[1] === 'b' ? 'black' : 'white';
            document.getElementById('white-panel').classList.remove('ring-2', 'ring-green-500', 'shadow-lg');
            document.getElementById('black-panel').classList.remove('ring-2', 'ring-green-500', 'shadow-lg');
            if (side === 'white') {
                document.getElementById('white-panel').classList.add('ring-2', 'ring-green-500', 'shadow-lg');
            } else {
                document.getElementById('black-panel').classList.add('ring-2', 'ring-green-500', 'shadow-lg');
            }
        } catch (e) {}
    }

    function setupPlayerPanels() {
        const playerPanels = document.querySelectorAll('.player-panel');
        playerPanels.forEach(panel => {
            const selectorButton = panel.querySelector('.player-selector-button');
            const selectorList = panel.querySelector('.player-selector-list');
            const llmOptions = panel.querySelectorAll('.llm-option');
            const playerInput = panel.querySelector('.player-input');
            const playerName = panel.querySelector('.player-name');
            const playerInfo = panel.querySelector('.player-info');
            const playerAvatar = panel.querySelector('.player-avatar');

            selectorButton.addEventListener('click', () => {
                selectorList.classList.toggle('hidden');
            });

            llmOptions.forEach(option => {
                option.addEventListener('click', () => {
                    if (option.dataset.deactivated === 'true') {
                        return;
                    }
                    const llmId = option.dataset.llmId;
                    
                    // Disable option in other panel
                    const otherPanel = [...playerPanels].find(p => p !== panel);
                    otherPanel.querySelectorAll('.llm-option').forEach(opt => {
                        if (opt.dataset.llmId === llmId) {
                            opt.classList.add('text-gray-400', 'dark:text-zinc-600', 'cursor-not-allowed');
                            opt.classList.remove('text-gray-900', 'dark:text-gray-100', 'hover:bg-green-50', 'dark:hover:bg-green-900/20', 'hover:text-green-700', 'dark:hover:text-green-300');
                        } else {
                            // Respect deactivated styling if present
                            opt.classList.remove('cursor-not-allowed');
                            if (opt.dataset.deactivated === 'true') {
                                opt.classList.add('text-gray-400', 'dark:text-zinc-500', 'cursor-not-allowed');
                                opt.classList.remove('text-gray-900', 'dark:text-gray-100');
                            } else {
                                opt.classList.remove('text-gray-400', 'dark:text-zinc-500', 'dark:text-zinc-600');
                                opt.classList.add('text-gray-900', 'dark:text-gray-100', 'hover:bg-green-50', 'dark:hover:bg-green-900/20', 'hover:text-green-700', 'dark:hover:text-green-300');
                            }
                        }
                    });

                    playerInput.value = llmId;
                    playerName.textContent = option.dataset.llmName;
                    playerInfo.textContent = `${option.dataset.llmProvider} | ${option.dataset.llmElo} ELO`;
					
					const svgEl = option.querySelector('svg');
					if (svgEl) {
						playerAvatar.innerHTML = svgEl.outerHTML;
					} else {
						const iconWrapper = option.querySelector('.w-6.h-6');
						playerAvatar.innerHTML = iconWrapper ? iconWrapper.innerHTML : '';
					}
                    playerAvatar.classList.remove('bg-gray-200', 'dark:bg-zinc-800', 'border-2', 'border-dashed', 'border-gray-300', 'dark:border-zinc-700');

                    selectorList.classList.add('hidden');
                });
            });
        });

        document.addEventListener('click', (e) => {
            playerPanels.forEach(panel => {
                if (!panel.contains(e.target)) {
                    panel.querySelector('.player-selector-list').classList.add('hidden');
                }
            });
        });
    }

    function fenToBoard(fen) {
        const board = [];
        const rows = fen.split(' ')[0].split('/');
        for (const row of rows) {
            const boardRow = [];
            for (const char of row) {
                if (isNaN(parseInt(char))) {
                    boardRow.push(char);
                } else {
                    for (let i = 0; i < parseInt(char); i++) {
                        boardRow.push('');
                    }
                }
            }
            board.push(boardRow);
        }
        return board;
    }

    function updateBoard(fen) {
        const board = fenToBoard(fen);
        const chessboard = document.getElementById('chessboard');
        const squares = chessboard.querySelectorAll('.flex.items-center.justify-center');

        board.flat().forEach((piece, index) => {
            const pieceImg = squares[index].querySelector('img.piece-img');
            if (!pieceImg) return;
            if (piece) {
                const colorCode = piece === piece.toUpperCase() ? 'w' : 'b';
                const typeCode = piece.toUpperCase();
                pieceImg.src = `/static/pieces/${colorCode}${typeCode}.svg?v=2`;
            } else {
                pieceImg.removeAttribute('src');
            }
        });
		// Recalculate panel heights after board updates (for xl screens)
		applyPanelHeights();
    }

    function updateStats(gameData) {
        if (gameData.color === 'white') {
            whiteTime += gameData.latency;
            whiteCost += gameData.cost;
            document.getElementById('white-time').textContent = `${whiteTime.toFixed(2)}s`;
            document.getElementById('white-cost').textContent = `$${whiteCost.toFixed(4)}`;
        } else {
            blackTime += gameData.latency;
            blackCost += gameData.cost;
            document.getElementById('black-time').textContent = `${blackTime.toFixed(2)}s`;
            document.getElementById('black-cost').textContent = `$${blackCost.toFixed(4)}`;
        }
    }

    function updateMoveHistory(gameData) {
        const moveHistoryContainer = document.getElementById(`${gameData.color}-moves`);
        
        // Clear the "Waiting for game to start..." message on the first move
        const initialMessage = moveHistoryContainer.querySelector('p');
        if (initialMessage && /Waiting for game to start/.test(initialMessage.innerText)) {
            moveHistoryContainer.innerHTML = '';
        }

        // Un-highlight the previous move and add a separator
        const lastMove = moveHistoryContainer.querySelector('.last-move');
        if (lastMove) {
            lastMove.classList.remove('last-move', 'font-bold');
            lastMove.classList.add('pt-3', 'mt-3', 'border-t', 'border-gray-200', 'dark:border-zinc-700');
        }
        
        const moveElement = document.createElement('div');
        // Add a class to identify the last move for highlighting
        moveElement.classList.add('last-move', 'font-bold'); 
        const moveText = gameData.move_uci || gameData.move_san || '';
        moveElement.innerHTML = `
            <p class="font-mono text-gray-800 dark:text-gray-200 font-bold">${gameData.move_number}. ${moveText}</p>
            <p class="text-gray-500 dark:text-gray-400 italic text-xs break-words">${gameData.rationale}</p>
        `;
        
        moveHistoryContainer.prepend(moveElement);
    }

    setupPlayerPanels();
    initStockfish();
    
    function setupNavigationControls() {
        const prevBtn = document.getElementById('nav-prev');
        const nextBtn = document.getElementById('nav-next');
        const prevBtnMobile = document.getElementById('nav-prev-mobile');
        const nextBtnMobile = document.getElementById('nav-next-mobile');
        
        function goPrev() {
            if (currentFenIndex > 0) setDisplayedFenByIndex(currentFenIndex - 1);
        }
        function goNext() {
            if (currentFenIndex < fenHistory.length - 1) setDisplayedFenByIndex(currentFenIndex + 1);
        }
        
        if (prevBtn) prevBtn.addEventListener('click', goPrev);
        if (nextBtn) nextBtn.addEventListener('click', goNext);
        if (prevBtnMobile) prevBtnMobile.addEventListener('click', goPrev);
        if (nextBtnMobile) nextBtnMobile.addEventListener('click', goNext);

        document.addEventListener('keydown', function(e) {
            const key = e.key || '';
            if (key === 'ArrowLeft') {
                if (currentFenIndex > 0) {
                    e.preventDefault();
                    setDisplayedFenByIndex(currentFenIndex - 1);
                }
            } else if (key === 'ArrowRight') {
                if (currentFenIndex < fenHistory.length - 1) {
                    e.preventDefault();
                    setDisplayedFenByIndex(currentFenIndex + 1);
                }
            } else if (key === 'ArrowUp') {
                if (fenHistory.length) {
                    e.preventDefault();
                    setDisplayedFenByIndex(0);
                }
            } else if (key === 'ArrowDown') {
                if (fenHistory.length) {
                    e.preventDefault();
                    setDisplayedFenByIndex(fenHistory.length - 1);
                }
            }
        });
        if (!fenHistory.length) {
            // Do not insert a default if server will provide history soon; keep empty to allow rebuild
            // fenHistory = [getStartFEN()];
            // currentFenIndex = 0;
        }
        updateNavUI();
    }

    // Height sync utilities (xl screens only)
    function applyPanelHeights() {
        try {
            const isXL = window.matchMedia('(min-width: 1280px)').matches;
            const whitePanel = document.getElementById('white-panel');
            const blackPanel = document.getElementById('black-panel');
            const boardEl = document.getElementById('chessboard');
            if (!whitePanel || !blackPanel) return;
            if (!isXL) {
                whitePanel.style.height = '';
                blackPanel.style.height = '';
                return;
            }
            if (!boardEl) return;
            const boardContainer = document.getElementById('chessboard-container');
            const boardCard = boardContainer || boardEl.parentElement || boardEl;
            const h = (boardCard && boardCard.offsetHeight) ? boardCard.offsetHeight : 0;
            if (h > 0) {
                function calcContentHeight(el, total) {
                    try {
                        const cs = window.getComputedStyle(el);
                        const box = (cs.boxSizing || '').toLowerCase();
                        if (box === 'border-box') return Math.max(0, total);
                        const pt = parseFloat(cs.paddingTop) || 0;
                        const pb = parseFloat(cs.paddingBottom) || 0;
                        const bt = parseFloat(cs.borderTopWidth) || 0;
                        const bb = parseFloat(cs.borderBottomWidth) || 0;
                        const extras = pt + pb + bt + bb;
                        return Math.max(0, total - extras);
                    } catch (e) { return Math.max(0, total); }
                }
                whitePanel.style.height = calcContentHeight(whitePanel, h) + 'px';
                blackPanel.style.height = calcContentHeight(blackPanel, h) + 'px';
            }
        } catch (e) {}
    }

    function setupHeightSync() {
        applyPanelHeights();
        const boardEl = document.getElementById('chessboard');
        if (boardEl && typeof ResizeObserver !== 'undefined') {
            try { if (window.__boardResizeObserver) window.__boardResizeObserver.disconnect(); } catch (e) {}
            try {
                const ro = new ResizeObserver(() => applyPanelHeights());
                // Observe the card wrapper to include padding/border changes
                const boardContainer = document.getElementById('chessboard-container');
                const boardCard = boardContainer || boardEl.parentElement || boardEl;
                ro.observe(boardCard);
                window.__boardResizeObserver = ro;
            } catch (e) {}
        }
        window.addEventListener('resize', applyPanelHeights);
        // Run again after initial layout settles
        requestAnimationFrame(applyPanelHeights);
        setTimeout(applyPanelHeights, 100);
    }

    setupHeightSync();
    setupNavigationControls();

    // Spectator mode via ?game=
    (function initSpectatorFromQuery() {
        const q = readQueryParam('game');
        if (!q) return;
        gameId = q;
        spectatorMode = true;
        const shareUrl = updateUrlWithGame(gameId);
        // Use the same Share button and toast styles as original page
        setButtonToShareMode(shareUrl);
        // A replay needs only the initial state. Subscribe only for live games.
        resyncState().then(() => {
            if (!isGameFinished) openEventStream();
        });
    })();
});
