/**
 * @fileoverview Booru to Eagle Saver - Main Content Script
 * 
 * Uses the Parser Registry system to automatically detect and use
 * the correct parser for the current site.
 * 
 * For Sankaku: buttons are enabled immediately, parsing happens in background.
 * When Save is clicked, we wait for elements and parse, then save.
 * 
 * @module main
 */

(function() {
  'use strict';

  console.log('[BooruEagle] Content script loaded on:', window.location.hostname);

  // ==================== TYPE DEFINITIONS ====================

  /**
   * @typedef {Object} PanelState
   * @property {string|null} site - Current site display name
   * @property {string|null} imageUrl - Original image URL
   * @property {string[]} tags - Array of tags
   * @property {string} status - Status type: idle|ready|loading|error|success|warning
   * @property {string} statusMessage - Human-readable status text
   * @property {boolean} setParentEnabled - Set Parent toggle state
   * @property {string|null} lockedParentId - Locked parent post ID
   * @property {boolean} postSaveEnabled - Post-save action toggle
   * @property {boolean} buttonsEnabled - Whether buttons are enabled
   * @property {string|null} postId - Post ID from URL
   * @property {ImageDimensions|null} dimensions - Image dimensions
   */

  // ==================== STATE ====================

  /** @type {ParsedData|null} */
  let currentParsedData = null;
  
  /** @type {BaseParser|null} */
  let currentParser = null;
  
  /** @type {BooruEaglePanel|null} */
  let currentPanel = null;
  
  /** @type {string|null} Current pending task ID */
  let currentTaskId = null;
  
  /** @type {boolean} Whether post-save close is pending */
  let pendingPostSaveClose = false;

  /** @type {Object} Custom hotkeys */
  let customHotkeys = {
    'hotkey-save': 'Alt+Z',
    'hotkey-parent': 'Alt+X',
    'hotkey-stop': 'Alt+C',
    'hotkey-postsave': 'Alt+A'
  };

  /** @type {Object} Extension settings (global, shared with parsers) */
  window.extensionSettings = window.extensionSettings || { parseNotes: true, fileNameFormat: 'postId' };

  // ==================== UTILITIES ====================

  /**
   * Check if we're on a Sankaku site
   * @returns {boolean}
   */
  function isSankakuSite() {
    return window.location.hostname.includes('sankakucomplex');
  }

  /**
   * Validate parsed data from parser
   * @param {ParsedData|null} data - Data to validate
   * @returns {boolean} True if data is valid and has required fields
   */
  function isValidParseResult(data) {
    return data !== null && 
           data !== undefined && 
           typeof data.imageUrl === 'string' && 
           data.imageUrl.length > 0;
  }

  /**
   * Extract original filename without extension from an image URL
   * @param {string} url
   * @returns {string|null}
   */
  function extractOriginalFilename(url) {
    if (!url || typeof url !== 'string') return null;
    try {
      const cleanUrl = url.split('?')[0].split('#')[0].replace(/\/+$/, '');
      const lastPart = cleanUrl.substring(cleanUrl.lastIndexOf('/') + 1);
      const decoded = decodeURIComponent(lastPart).trim();
      if (!decoded) return null;
      const nameWithoutExt = decoded.replace(/\.[a-zA-Z0-9]{2,5}$/i, '').trim();
      return nameWithoutExt || null;
    } catch (e) {
      return null;
    }
  }

  /**
   * Wait for all critical page elements to appear
   * Uses SankakuParser.waitForElement with polling for reliability
   * @param {string[]} selectors - Array of CSS selectors to wait for
   * @param {number} [timeout] - Max time to wait per element (ms)
   * @returns {Promise<(Element|null)[]>} Array of found elements (null if not found)
   */
  async function waitForPageElements(selectors, timeout = TIMEOUTS.ELEMENT_WAIT) {
    return Promise.all(
      selectors.map(selector => SankakuParser.waitForElement(selector, timeout))
    );
  }

  /**
   * Wait for CRITICAL page elements only (needed for image URL and post ID)
   * Non-critical elements (like tag sidebar) are NOT waited for here
   * @param {number} [timeout] - Max time to wait per element (ms)
   * @returns {Promise<(Element|null)[]>} Array of found elements
   */
  async function waitForCriticalElements(timeout = TIMEOUTS.ELEMENT_WAIT) {
    return waitForPageElements([
      SANKAKU_SELECTORS.HIGHRES,
      SANKAKU_SELECTORS.HIDDEN_POST_ID,
      SANKAKU_SELECTORS.IMAGE
    ], timeout);
  }

  /**
   * Wait for non-critical elements (tags, dimensions) in the background
   * Does not block the main flow - updates panel when data becomes available
   *
   * For Sankaku: waits for tag sidebar AND image dimensions (orig_width/orig_height)
   * - Tags appear when #tag-sidebar is loaded
   * - Dimensions appear when #image gets orig_width/orig_height attributes
   * Both typically arrive together from the same Sankaku API response
   *
   * @param {BaseParser} parser - The site parser
   * @param {BooruEaglePanel} panel - The panel instance
   */
  async function waitForTagsInBackground(parser, panel) {
    try {
      // Wait for actual tag links inside #tag-sidebar (Sankaku populates <li> items asynchronously)
      const tagItem = await SankakuParser.waitForElement(
        '#tag-sidebar li a.tag-link',
        TIMEOUTS.ELEMENT_WAIT
      );

      if (!tagItem || !currentParsedData) return;

      // Also wait for image dimensions to be available (orig_width/orig_height on #image)
      // Sankaku sets these attributes dynamically after loading post metadata
      await SankakuParser.waitForElement(
        `${SANKAKU_SELECTORS.IMAGE}[orig_width][orig_height]`,
        3000
      );

      // Re-parse to get all data now that tags and dimensions are loaded
      const updatedData = await parser.parse();
      if (updatedData) {
        const panelUpdate = {};

        // Update tags if we got any
        if (updatedData.tags && updatedData.tags.length > 0) {
          currentParsedData.tags = updatedData.tags;
          panelUpdate.tags = updatedData.tags;
        }

        // Update annotation/notes if available
        if (updatedData.annotation) {
          currentParsedData.annotation = updatedData.annotation;
        }

        // Update dimensions if we now have them (were 0x0 before)
        if (updatedData.dimensions &&
            (updatedData.dimensions.width > 0 || updatedData.dimensions.height > 0) &&
            (!currentParsedData.dimensions ||
             (currentParsedData.dimensions.width === 0 && currentParsedData.dimensions.height === 0))) {
          currentParsedData.dimensions = updatedData.dimensions;
          panelUpdate.dimensions = updatedData.dimensions;
        }

        if (Object.keys(panelUpdate).length > 0) {
          panel.updateData(panelUpdate);
          console.log(`[BooruEagle] Background data updated: ${JSON.stringify(panelUpdate)}`);
        }
      }
    } catch (e) {
      console.warn('[BooruEagle] Background tags parsing failed:', e);
    }
  }

  /**
   * Wait for page elements and parse data
   * Centralized function that handles element waiting + parsing + validation
   * For Sankaku: tries immediate parse first, only waits if needed.
   * Tags are loaded in background when #tag-sidebar appears.
   * @param {BaseParser} parser - The site parser
   * @param {BooruEaglePanel} panel - The panel instance
   * @param {Object} [options] - Optional settings
   * @param {boolean} [options.waitForElements=true] - Whether to wait for elements
   * @param {number} [options.elementTimeout] - Custom element wait timeout
   * @param {boolean} [options.quickParse=false] - If true, try immediate parse first (Sankaku)
   * @returns {Promise<ParsedData|null>} Parsed data or null if failed
   */
  async function ensureParsedData(parser, panel, options = {}) {
    const {
      waitForElements = true,
      elementTimeout = TIMEOUTS.ELEMENT_WAIT,
      quickParse = false
    } = options;

    // For Sankaku quick parse: try parsing immediately first
    if (quickParse && isSankakuSite()) {
      const immediateData = await parser.parse();
      if (isValidParseResult(immediateData)) {
        // Immediate parse succeeded - no need to wait
        console.log('[BooruEagle] Sankaku immediate parse succeeded');
        currentParsedData = immediateData;
        panel.updateData({
          imageUrl: immediateData.imageUrl,
          tags: immediateData.tags,
          postId: immediateData.postId,
          dimensions: immediateData.dimensions
        });
        checkCurrentPostCollected(parser, panel, immediateData);

        // Load tags in background
        waitForTagsInBackground(parser, panel);
        return immediateData;
      }
      console.log('[BooruEagle] Sankaku immediate parse failed, waiting for elements...');
    }

    // Wait for elements if needed (Sankaku-specific)
    if (waitForElements && isSankakuSite()) {
      if (quickParse) {
        // Quick mode: only wait for critical elements (URL, ID, image)
        await waitForCriticalElements(elementTimeout);
      } else {
        // Full mode: wait for all elements including tags
        await waitForPageElements([
          SANKAKU_SELECTORS.TAG_SIDEBAR,
          SANKAKU_SELECTORS.HIGHRES,
          SANKAKU_SELECTORS.HIDDEN_POST_ID,
          SANKAKU_SELECTORS.IMAGE
        ], elementTimeout);

        // Additional delay for rendering
        await new Promise(r => setTimeout(r, TIMEOUTS.ELEMENT_RENDER_DELAY));
      }
    }

    // Parse the page
    const data = await parser.parse();

    // Validate result
    if (!isValidParseResult(data)) {
      console.warn('[BooruEagle] Parse result invalid:', {
        hasData: !!data,
        hasImageUrl: !!data?.imageUrl,
        tagsCount: data?.tags?.length || 0,
        postId: data?.postId
      });
      return null;
    }

    // Store parsed data
    currentParsedData = data;

    // Update panel
    panel.updateData({
      imageUrl: data.imageUrl,
      tags: data.tags,
      postId: data.postId,
      dimensions: data.dimensions
    });
    checkCurrentPostCollected(parser, panel, data);

    // For Sankaku quick parse: start loading tags in background
    if (quickParse && isSankakuSite()) {
      waitForTagsInBackground(parser, panel);
    }

    return data;
  }

  /**
   * Check whether the current post page is already collected in Eagle (by postKey)
   * and update the panel Save button ("recollect" in purple vs "Save")
   * @param {BaseParser} parser
   * @param {BooruEaglePanel} panel
   * @param {ParsedData|null} [parsedData=null]
   */
  async function checkCurrentPostCollected(parser, panel, parsedData = null) {
    if (!parser || !panel || !parser.isPostPage()) return;

    try {
      const postId = parsedData?.postId || (typeof parser.getPostId === 'function' ? parser.getPostId() : null) || panel.state?.postId;
      const postKey = (postId && typeof buildPostKey === 'function')
        ? buildPostKey(window.location.hostname, postId)
        : null;

      if (!postKey) return;

      const response = await chrome.runtime.sendMessage({
        action: 'checkCollectedSingle',
        postKey
      });

      if (panel === currentPanel) {
        panel.setCollectedState(!!response?.collected);
      }
    } catch (e) {
      // Ignore messaging errors
    }
  }

  /**
   * Update panel status with tag count
   * @param {BooruEaglePanel} panel - Panel instance
   * @param {string} status - Status type
   * @param {string} [message] - Optional message
   */
  function updateStatusWithTags(panel, status, message) {
    const tagsCount = currentParsedData?.tags?.length || 0;
    const msg = message || `${tagsCount} tags`;
    panel.updateStatus(status, msg);
  }

  // ==================== INITIALIZATION ====================

  /** @type {MainPageButtons|null} Main page buttons instance */
  let mainPageButtons = null;

  /** @type {BooruEagleQueuePanel|null} Queue panel instance */
  let queuePanel = null;

  /** @type {MicroFixes|null} Micro-fixes instance */
  let microFixes = null;

  /** @type {number} Generation counter to prevent concurrent init() calls from creating duplicate panels */
  let currentInitGeneration = 0;

  /**
   * Initialize the extension using the parser registry system
   */
  async function init() {
    const myGeneration = ++currentInitGeneration;
    console.log('[BooruEagle] Initializing with parser registry...');

    // Load extension settings from storage
    try {
      const stored = await chrome.storage.local.get('settings');
      if (myGeneration !== currentInitGeneration) return;
      if (stored.settings) {
        window.extensionSettings = { ...window.extensionSettings, ...stored.settings };
      }
    } catch (e) {
      console.warn('[BooruEagle] Could not load settings:', e);
    }

    if (myGeneration !== currentInitGeneration) return;

    const registry = new ParserRegistry();
    const parser = registry.findParser();

    if (!parser) {
      console.warn('[BooruEagle] No parser found for this site:', window.location.hostname);
      return;
    }

    currentParser = parser;
    console.log('[BooruEagle] Using parser:', parser.getSiteName());

    const isPostPage = parser.isPostPage();

    // Ensure any previous panel instance is closed before creating a new one
    if (currentPanel) {
      currentPanel.close();
      currentPanel = null;
    }

    // Create panel
    const panel = new BooruEaglePanel();
    currentPanel = panel;

    // Initialize queue panel (shows queue when >1 tasks)
    if (typeof BooruEagleQueuePanel !== 'undefined') {
      queuePanel = new BooruEagleQueuePanel();
    }

    // Initialize main page buttons (for main/search pages)
    initMainPageButtons();

    // Initialize micro-fixes
    if (typeof MicroFixes !== 'undefined') {
      microFixes = new MicroFixes();
      microFixes.applyAll(window.extensionSettings);
    }
    
    // Apply saved position
    setTimeout(() => panel.applyPosition(), TIMEOUTS.PANEL_POSITION_DELAY);
    
    // Set site name
    panel.setSite(parser.getSiteName());

    // Load custom hotkeys
    try {
      const stored = await chrome.storage.local.get('hotkeys');
      if (stored.hotkeys) {
        customHotkeys = { ...customHotkeys, ...stored.hotkeys };
      }
    } catch (e) {
      console.warn('[BooruEagle] Could not load hotkeys:', e);
    }

    // Register keyboard listener for custom hotkeys
    if (!window._booruEagleKeyboardListenerRegistered) {
      window._booruEagleKeyboardListenerRegistered = true;
      window.addEventListener('keydown', handleKeyDown, true);
    }
    
    // Set up storage listener BEFORE any early returns
    // This ensures progress is synced on ALL pages (main + post)
    // NOTE: This listener is registered only once per content script instance
    // (not re-registered on SPA navigation since init() is called once per URL change)
    if (!window._booruEagleStorageListenerRegistered) {
      window._booruEagleStorageListenerRegistered = true;
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'local') return;
        if (changes['collected-cache-timestamp']) {
          if (currentParser && currentPanel && currentParser.isPostPage()) {
            checkCurrentPostCollected(currentParser, currentPanel, currentParsedData);
          }
        }
        if (!changes['save-progress']) return;
        
        const progressData = changes['save-progress'].newValue;
        
        // Handle case when progress is cleared (storage entry removed)
        if (!progressData) {
          if (currentPanel) {
            currentPanel.resetSaveButton();
          }
          return;
        }
        
        // Update ALL tabs uniformly - progress bar and button text
        if (currentPanel) {
          const saveBtn = currentPanel.panel?.querySelector('#panel-save-btn');
          const progressFill = saveBtn?.querySelector('.btn-progress-fill');
          const btnText = saveBtn?.querySelector('.btn-text');
          
          // Update progress bar fill
          if (progressFill) {
            progressFill.style.setProperty('--progress', `${Math.min(100, Math.max(0, progressData.progress))}%`);
          }
          
          // Update button text on ALL tabs
          if (btnText) {
            if (progressData.text) {
              btnText.textContent = progressData.text;
            } else if (progressData.progress === 0) {
              // No text and progress is 0 - reset to default ("recollect" if collected, else "Save")
              btnText.textContent = currentPanel.state.isCollected ? 'recollect' : 'Save';
            }
          }
          
          // Add/remove saving class for visual styling
          if (saveBtn) {
            saveBtn.classList.toggle('collected', !!currentPanel.state.isCollected);
            if (progressData.progress > 0 && progressData.progress < 100) {
              saveBtn.classList.add('saving');
            } else {
              // Progress is 0 or 100+ - not in saving state
              saveBtn.classList.remove('saving');
            }
            
            // Re-enable button when progress is 0 (queue cleared or no active download)
            // Only if the button should be enabled on this page (post page)
            if (progressData.progress === 0 && saveBtn.disabled && currentPanel.state.buttonsEnabled) {
              saveBtn.disabled = false;
            }
          }
        }
      });
    }

    // Listen for save events from panel (registered ONCE to prevent duplication on SPA navigation)
    if (!window._booruEagleSaveListenerRegistered) {
      window._booruEagleSaveListenerRegistered = true;
      window.addEventListener('booru-eagle-save', async (event) => {
        const saveData = event.detail;
        await handleSave(currentParser, currentPanel, saveData);
      });
    }

    // Listen for messages from background (save results, hotkey actions, hidden tab)
    // Registered ONCE BEFORE early return so main pages also receive messages & hotkeys
    if (!window._booruEagleRuntimeListenerRegistered) {
      window._booruEagleRuntimeListenerRegistered = true;
      chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message.action === 'saveResult') {
          if (message.taskId?.startsWith('hidden-')) {
            if (message.success) {
              console.log('[BooruEagle] Hidden tab save completed successfully');
              if (currentPanel) {
                currentPanel.updateStatus('success', 'Saved to Eagle!');
                if (message.sampleOnly) {
                  currentPanel.showToast('Saved a reduced sample — original not found on the post page', 'warning');
                } else {
                  currentPanel.showToast('Image saved to Eagle successfully!', 'success');
                }

                if (message.postSaveEnabled) {
                  console.log('[BooruEagle] Post-Save enabled: closing tab in 1s...');
                  currentPanel.showToast('Closing tab in 1 second...', 'info');

                  setTimeout(() => {
                    try {
                      chrome.runtime.sendMessage({ action: 'closeCurrentTab' });
                    } catch (e) {
                      console.warn('[BooruEagle] Could not send closeCurrentTab:', e);
                    }
                  }, TIMEOUTS.POST_SAVE_CLOSE);
                }
              }
            } else {
              console.error('[BooruEagle] Hidden tab save failed:', message.error);
              if (currentPanel) {
                currentPanel.updateStatus('error', 'Save failed');
                currentPanel.showToast(`Save failed: ${message.error || 'Unknown error'}`, 'error');
              }
            }
            if (currentPanel) {
              currentPanel.resetSaveButton();
            }
          } else {
            handleSaveResult(message);
          }
          sendResponse({ ok: true });
        } else if (message.action === 'hotkeyAction') {
          if (currentParser && currentPanel) {
            handleHotkeyAction(message.type, currentParser, currentPanel);
          }
          sendResponse({ ok: true });
        } else if (message.action === 'parseForMainPageSave') {
          handleParseForMainPageSave(message).then(sendResponse);
          return true;
        } else if (message.action === 'pageFetchStart') {
          handlePageFetchStart(message).then(sendResponse);
          return true;
        } else if (message.action === 'pageFetchChunk') {
          handlePageFetchChunk(message).then(sendResponse);
          return true;
        } else if (message.action === 'pageFetchRelease') {
          pageFetchStore.delete(message.id);
          sendResponse({ ok: true });
        } else if (message.action === 'pingContentScript') {
          sendResponse(handlePingContentScript());
        } else if (message.action === 'hotkeysUpdated') {
          if (message.hotkeys) {
            customHotkeys = { ...customHotkeys, ...message.hotkeys };
            console.log('[BooruEagle] Hotkeys updated:', customHotkeys);
          }
          sendResponse({ ok: true });
        } else if (message.action === 'settingsChanged') {
          if (message.settings) {
            window.extensionSettings = { ...window.extensionSettings, ...message.settings };
            console.log('[BooruEagle] Settings updated:', window.extensionSettings);

            if (microFixes) {
              microFixes.applyAll(window.extensionSettings);
            }
          }
          sendResponse({ ok: true });
        } else if (message.action === 'captchaDetected') {
          console.log('[BooruEagle] CAPTCHA detected on hidden tab:', message.postUrl);
          if (currentPanel) {
            currentPanel.showToast('CAPTCHA detected on hidden tab, retrying...', 'warning');
          }
          sendResponse({ ok: true });
        } else if (message.action === 'captchaSolved') {
          console.log('[BooruEagle] CAPTCHA solved elsewhere, checking this page...');
          if (typeof Rule34Parser !== 'undefined' && Rule34Parser.getBlockerType()) {
            if (currentPanel) {
              currentPanel.updateStatus('info', 'CAPTCHA solved, reloading...');
              currentPanel.showToast('CAPTCHA solved on another tab! Reloading...', 'success');
            }
            setTimeout(() => {
              window.location.reload();
            }, 1500);
          }
          sendResponse({ ok: true });
          } else if (message.action === 'hiddenTabBlocked') {
            console.log('[BooruEagle] Hidden tab blocked:', message.blockerType, 'for post', message.postId);
            if (currentPanel) {
              if (message.blockerType === 'captcha') {
                currentPanel.showToast('CAPTCHA blocked. Open rule34 in a tab and solve it.', 'warning');
              } else {
                currentPanel.showToast(`Rate limited for post #${message.postId}. Retrying...`, 'warning');
              }
            }
            sendResponse({ ok: true });
          } else if (message.action === 'collectedItemAdded' || message.action === 'collectedCacheUpdated') {
            if (currentParser && currentPanel && currentParser.isPostPage()) {
              checkCurrentPostCollected(currentParser, currentPanel, currentParsedData);
            }
            sendResponse({ ok: true });
          }
        });
      }

    if (!isPostPage) {
      console.log('[BooruEagle] Not on a post page');
      panel.updateStatus('warning', 'Open an image post to save');
      panel.setPostSaveEnabled(true);
      // Initialize progress from storage even on main pages
      initProgressFromStorage();
      return;
    }

    // ==================== RULE34 BLOCKED PAGE DETECTION ====================
    // Check if current page is blocked (429 rate limit or CAPTCHA)
    if (window.location.hostname.includes('rule34') && typeof Rule34Parser !== 'undefined') {
      const blockerType = Rule34Parser.getBlockerType();
      
      if (blockerType === 'rate_limit') {
        // 429 rate limiting: auto-refresh after delay
        console.log('[BooruEagle] Rate limited (429), auto-refreshing in 2s...');
        panel.updateStatus('warning', 'Rate limited, retrying...');
        panel.showToast('429 rate limit detected. Retrying in 2 seconds...', 'warning');
        
        // Store current URL for post-refresh re-parse
        setTimeout(() => {
          window.location.reload();
        }, 2000);
        return;
      }
      
      if (blockerType === 'captcha') {
        // CAPTCHA page: focus this tab so the user can manually click the checkbox
        console.log('[BooruEagle] CAPTCHA detected on post page — switching to tab for manual solve...');
        panel.updateStatus('warning', 'CAPTCHA required!');
        panel.showToast('CAPTCHA detected! Please solve it to continue.', 'warning');

        chrome.runtime.sendMessage({
          action: 'focusTab',
          reason: 'captcha'
        }).catch(() => {});
        
        // Try to bring the panel to attention
        if (panel.panel) {
          panel.panel.style.setProperty('z-index', '99999', 'important');
          
          // Create a prominent notification banner
          const banner = document.createElement('div');
          banner.id = 'booru-eagle-captcha-banner';
          banner.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            right: 0;
            background: #ff4444;
            color: white;
            padding: 12px 20px;
            text-align: center;
            font-size: 16px;
            font-weight: bold;
            z-index: 999999;
            box-shadow: 0 2px 10px rgba(0,0,0,0.3);
          `;
          const postId = parser.getPostId ? parser.getPostId() : 'unknown';
          banner.textContent = `⚠️ CAPTCHA required! Please solve the CAPTCHA below to continue saving (post #${postId})`;
          
          // Add close button
          const closeBtn = document.createElement('button');
          closeBtn.textContent = '✕';
          closeBtn.style.cssText = `
            position: absolute;
            right: 10px;
            top: 50%;
            transform: translateY(-50%);
            background: transparent;
            border: 1px solid rgba(255,255,255,0.5);
            color: white;
            font-size: 18px;
            cursor: pointer;
            padding: 2px 8px;
            border-radius: 3px;
          `;
          closeBtn.onclick = () => banner.remove();
          banner.appendChild(closeBtn);
          document.body.prepend(banner);
          
          // Auto-dismiss after solving CAPTCHA or after 2 minutes
          const checkCaptchaSolved = setInterval(() => {
            if (!Rule34Parser.isCaptchaPage()) {
              // CAPTCHA solved - remove banner and refresh
              banner.remove();
              clearInterval(checkCaptchaSolved);
              console.log('[BooruEagle] CAPTCHA solved, proceeding...');
              panel.updateStatus('info', 'Loading...');
              panel.showToast('CAPTCHA solved! Loading page...', 'success');
              
              // Re-init to let other blocked pages know
              chrome.runtime.sendMessage({
                action: 'captchaSolved',
                hostname: window.location.hostname
              }).catch(() => {});
              
              // Continue normal initialization
              setTimeout(() => {
                if (isSankakuSite()) {
                  parseInBackground(parser, panel).catch(e => {
                    console.warn('[BooruEagle] Background parse failed:', e);
                  });
                } else {
                  parsePage(parser, panel);
                }
              }, 500);
            }
          }, 1000);
          
          // Store interval for cleanup
          window._captchaCheckInterval = checkCaptchaSolved;
          
          // Remove banner after 2 minutes
          setTimeout(() => {
            clearInterval(checkCaptchaSolved);
            if (banner.parentNode) banner.remove();
          }, 120000);
        }
        
        return;
      }
    }
    
    // Sankaku: enable buttons immediately, parse in background
    if (isSankakuSite()) {
      console.log('[BooruEagle] Sankaku detected - enabling buttons immediately, parsing in background...');
      panel.updateStatus('info', 'Loading...');
      panel.setButtonsEnabled(true);
      checkCurrentPostCollected(parser, panel);
      
      // Parse in background - don't block UI
      parseInBackground(parser, panel).catch(e => {
        console.warn('[BooruEagle] Background parse failed:', e);
      });
    } else {
      // Other sites: parse normally
      await parsePage(parser, panel);
    }

    // Notify background script
    chrome.runtime.sendMessage({ action: 'panelReady' });
    
    // Check for active download progress from storage (in case we navigated to a different page)
    initProgressFromStorage();
    
    console.log('[BooruEagle] Initialization complete');
  }

  /**
   * Initialize main page buttons for main/search pages
   */
  function initMainPageButtons() {
    // Only initialize on main pages (not post pages)
    if (currentParser?.isPostPage()) {
      return;
    }
    
    console.log('[BooruEagle] Initializing main page buttons...');
    
    if (typeof MainPageButtons !== 'undefined') {
      mainPageButtons = new MainPageButtons();
    } else {
      console.warn('[BooruEagle] MainPageButtons class not available');
    }
  }

  /**
   * Download image by extracting from the page's <img> element via canvas
   * Uses the existing image element that's already loaded on the page
   * @param {string} url - Image URL (for reference)
   * @returns {Promise<string>} Base64 data URL
   */
  function downloadImageViaCanvas(url) {
    return new Promise((resolve, reject) => {
      // Find the main image element on the page (already loaded)
      const imgEl = document.querySelector('#image');
      
      if (!imgEl) {
        reject(new Error('Image element #image not found on page'));
        return;
      }
      
      console.log('[Gelbooru] Found image element:', imgEl.src);
      
      // Wait a moment for image to fully load
      if (imgEl.complete && imgEl.naturalWidth > 0) {
        extractFromImageElement(imgEl, resolve, reject);
      } else {
        imgEl.onload = function() {
          extractFromImageElement(imgEl, resolve, reject);
        };
        imgEl.onerror = function() {
          reject(new Error('Image failed to load'));
        };
      }
    });
  }
  
  /**
   * Extract image data from an already-loaded img element via canvas
   * Note: Will fail with tainted canvas if image has CORS restrictions
   */
  function extractFromImageElement(imgEl, resolve, reject) {
    try {
      // Create canvas and draw image
      const canvas = document.createElement('canvas');
      canvas.width = imgEl.naturalWidth;
      canvas.height = imgEl.naturalHeight;
      
      const ctx = canvas.getContext('2d');
      ctx.drawImage(imgEl, 0, 0);
      
      // Convert to base64
      const base64 = canvas.toDataURL('image/png');
      console.log('[Gelbooru] Canvas extraction successful, size:', base64.length, 'bytes');
      resolve(base64);
    } catch (canvasError) {
      // Canvas tainted by CORS - cannot extract
      reject(new Error('Canvas tainted by CORS: ' + canvasError.message));
    }
  }

  // ==================== PAGE-CONTEXT FILE FETCH ====================
  // Some CDNs (cdn.donmai.us) put a Cloudflare challenge in front of requests made by the
  // service worker (HTTP 403 + HTML), while requests from the page itself pass. The background
  // worker asks the post tab to fetch the file and pulls it back in base64 chunks
  // (a single runtime message is limited to 64MB).

  /** @type {Map<string, {blob: Blob, timer: number}>} */
  const pageFetchStore = new Map();
  const PAGE_FETCH_TIMEOUT_MS = 360000;
  const PAGE_FETCH_KEEP_MS = 600000;

  /**
   * Fetch a file with the page's cookies/origin and keep it until the background pulls it
   * @param {{url: string}} message
   * @returns {Promise<{success: boolean, id?: string, size?: number, mimeType?: string, error?: string}>}
   */
  async function handlePageFetchStart({ url }) {
    try {
      const response = await fetch(url, {
        credentials: 'include',
        cache: 'no-store',
        signal: AbortSignal.timeout(PAGE_FETCH_TIMEOUT_MS)
      });
      if (!response.ok) return { success: false, error: `HTTP ${response.status}` };
      const mimeType = response.headers.get('content-type') || '';
      if (mimeType.includes('text/html')) return { success: false, error: 'Received HTML instead of image' };
      const blob = await response.blob();
      const id = `pf-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
      const timer = setTimeout(() => pageFetchStore.delete(id), PAGE_FETCH_KEEP_MS);
      pageFetchStore.set(id, { blob, timer });
      return { success: true, id, size: blob.size, mimeType: mimeType || blob.type };
    } catch (e) {
      return { success: false, error: e.name === 'TimeoutError' ? 'Page fetch timed out' : e.message };
    }
  }

  /**
   * Return a slice of a fetched file as base64 (offset/length must be multiples of 3
   * so the chunks concatenate into one valid base64 string)
   * @param {{id: string, offset: number, length: number}} message
   * @returns {Promise<{success: boolean, data?: string, error?: string}>}
   */
  async function handlePageFetchChunk({ id, offset, length }) {
    const entry = pageFetchStore.get(id);
    if (!entry) return { success: false, error: 'Page fetch data expired' };
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error || new Error('Failed to read chunk'));
        reader.readAsDataURL(entry.blob.slice(offset, offset + length));
      });
      if (offset + length >= entry.blob.size) {
        clearTimeout(entry.timer);
        pageFetchStore.delete(id);
      }
      return { success: true, data: dataUrl.slice(dataUrl.indexOf(',') + 1) };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  /**
   * Handle parse request from hidden tab (for main page save)
   * Called when background worker sends 'parseForMainPageSave' message
   * Waits for page elements to load before parsing (important for Sankaku)
   * For rule34, checks for blocked pages (429/CAPTCHA) first
   * For gelbooru, also downloads the image as base64
   */
  async function handleParseForMainPageSave(message) {
    if (!currentParser) {
      return { success: false, error: 'No parser available' };
    }

    try {
      // Check for blocked pages (429 or CAPTCHA) - only if requested
      const shouldCheckBlocker = message?.checkBlocker === true;
      if (shouldCheckBlocker && typeof Rule34Parser !== 'undefined') {
        const blockerType = Rule34Parser.getBlockerType();
        if (blockerType) {
          console.log(`[BooruEagle] Hidden tab: page blocked (${blockerType}), notifying background`);
          return { 
            blocked: true, 
            blockerType: blockerType,
            success: false
          };
        }
      }

      // For Sankaku, wait for CRITICAL elements AND tag links in #tag-sidebar
      if (isSankakuSite()) {
        console.log('[BooruEagle] Hidden tab: waiting for Sankaku elements and tags...');
        const elements = await Promise.all([
          SankakuParser.waitForElement(SANKAKU_SELECTORS.HIGHRES, 10000),
          SankakuParser.waitForElement(SANKAKU_SELECTORS.HIDDEN_POST_ID, 10000),
          SankakuParser.waitForElement(SANKAKU_SELECTORS.IMAGE, 10000),
          SankakuParser.waitForElement('#tag-sidebar li a.tag-link', 10000)
        ]);

        // Check if critical elements were found
        if (!elements[0] || !elements[1]) {
          console.warn('[BooruEagle] Hidden tab: critical elements not found');
        }

        // Minimal delay for rendering
        await new Promise(r => setTimeout(r, 300));
      }
      
      // Parse the page (async for rule34 notes support)
      const data = await currentParser.parse();

      if (!data || !data.imageUrl) {
        // If no image URL parsed and it's rule34, might be blocked
        if (shouldCheckBlocker && window.location.hostname.includes('rule34')) {
          const blockerType = Rule34Parser.getBlockerType();
          if (blockerType) {
            return { blocked: true, blockerType, success: false };
          }
        }
        return { success: false, error: 'Could not parse post data' };
      }

      console.log('[BooruEagle] Hidden tab parse result:', {
        imageUrl: data.imageUrl,
        tagsCount: data.tags?.length || 0,
        postId: data.postId
      });
      
      const sampleOnly = typeof BaseParser !== 'undefined' && BaseParser.isSampleImageUrl(data.imageUrl);
      if (sampleOnly) {
        console.warn('[BooruEagle] Hidden tab: original image link not found, only a sample is available:', data.imageUrl);
      }

      // For gelbooru, try canvas extraction but fall back to URL-only
      let base64Data = null;
      if (window.location.hostname.includes('gelbooru')) {
        console.log('[BooruEagle] Hidden tab: trying canvas extraction for gelbooru...');
        try {
          base64Data = await downloadImageViaCanvas(data.imageUrl);
          console.log('[BooruEagle] Hidden tab: image extracted via canvas, size:', base64Data.length, 'bytes');
        } catch (downloadError) {
          console.warn('[BooruEagle] Hidden tab: Canvas extraction failed, falling back to URL:', downloadError.message);
          // Don't throw - let background worker use saveToEagleURL instead
          base64Data = null;
        }
      }
      
      return { success: true, data, base64: base64Data, sampleOnly };
    } catch (error) {
      console.error('[BooruEagle] Hidden tab parse error:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Handle ping from background (for hidden tab readiness check)
   */
  function handlePingContentScript() {
    return { pong: true, url: window.location.href };
  }

  /**
   * Initialize progress from storage (for when navigating between pages during active downloads)
   */
  async function initProgressFromStorage() {
    try {
      const result = await chrome.storage.local.get('save-progress');
      if (result['save-progress'] && currentPanel) {
        const progressData = result['save-progress'];
        const saveBtn = currentPanel.panel?.querySelector('#panel-save-btn');
        const progressFill = saveBtn?.querySelector('.btn-progress-fill');
        const btnText = saveBtn?.querySelector('.btn-text');
        
        // Apply current progress
        if (progressFill) {
          progressFill.style.setProperty('--progress', `${Math.min(100, Math.max(0, progressData.progress))}%`);
        }
        
        if (btnText && progressData.text) {
          btnText.textContent = progressData.text;
        }
        
        if (saveBtn) {
          if (progressData.progress > 0 && progressData.progress < 100) {
            saveBtn.classList.add('saving');
          }
          // Re-enable button if progress is 0 and buttons are enabled for this page
          if (progressData.progress === 0 && saveBtn.disabled && currentPanel.state.buttonsEnabled) {
            saveBtn.disabled = false;
          }
        }
      }
    } catch (e) {
      console.warn('[BooruEagle] Could not init progress from storage:', e);
    }
  }

  // ==================== PARSING ====================

  /**
   * Parse page data and update panel
   * Unified function used for all sites
   * @param {BaseParser} parser - The site parser
   * @param {BooruEaglePanel} panel - The panel instance
   * @param {Object} [options] - Optional settings
   * @param {boolean} [options.waitForElements=false] - Whether to wait for elements (Sankaku)
   */
  async function parsePage(parser, panel, options = {}) {
    const { waitForElements = false, quickParse = false } = options;
    console.log('[BooruEagle] parsePage called, waitForElements:', waitForElements, 'quickParse:', quickParse);

    const data = await ensureParsedData(parser, panel, {
      waitForElements,
      quickParse,
      elementTimeout: TIMEOUTS.ELEMENT_WAIT
    });

    console.log('[BooruEagle] parsePage: ensureParsedData returned:', !!data);

    if (!data) {
      console.error('[BooruEagle] Failed to get image URL');
      panel.updateStatus('error', 'Could not find image');
      return;
    }

    console.log('[BooruEagle] parsePage: calling setButtonsEnabled(true)');
    panel.setButtonsEnabled(true);

    // Check Eagle connection
    try {
      const result = await chrome.runtime.sendMessage({ action: 'checkEagleConnection' });
      if (!result?.connected) {
        updateStatusWithTags(panel, 'warning', `${data.tags?.length || 0} tags - Eagle offline`);
        return;
      }
    } catch (e) {
      console.warn('[BooruEagle] Could not check Eagle:', e);
    }

    updateStatusWithTags(panel, 'ready');
    console.log('[BooruEagle] parsePage completed');
  }

  /**
   * Parse page data in background for Sankaku (doesn't block UI)
   * Uses quickParse mode - waits only for critical elements (URL, ID), then parses.
   * Tags are loaded asynchronously in background.
   * @param {BaseParser} parser - The site parser
   * @param {BooruEaglePanel} panel - The panel instance
   */
  async function parseInBackground(parser, panel) {
    console.log('[BooruEagle] Background parse started (quick mode)...');
    await parsePage(parser, panel, { waitForElements: true, quickParse: true });
  }

  // ==================== SAVE HANDLER ====================

  /**
   * Handle save button click - enqueues download+save in unified queue
   * Order is captured immediately at click time, download happens in parallel
   * Save queue processes tasks in FIFO order, waiting for downloads
   * @param {BaseParser} parser - The site parser
   * @param {BooruEaglePanel} panel - The panel instance
   * @param {Object} saveData - Data from panel state
   */
  async function handleSave(parser, panel, saveData) {
    // If we don't have parsed data yet, parse now
    if (!currentParsedData || !currentParsedData.imageUrl) {
      console.log('[BooruEagle] No parsed data, parsing now...');
      panel.updateStatus('info', 'Loading page...');

      const data = await ensureParsedData(parser, panel, {
        waitForElements: isSankakuSite(),
        quickParse: isSankakuSite()  // Sankaku: only wait for critical elements
      });

      if (!data) {
        panel.updateStatus('error', 'Could not find image');
        panel.showToast('Could not find image on page', 'error');
        reenableSaveButton(panel);
        return;
      }
    }
    
    // For Sankaku: if user clicked Save before background tag loading finished, wait for tags now
    if (isSankakuSite() && (!currentParsedData.tags || currentParsedData.tags.length === 0)) {
      console.log('[BooruEagle] Sankaku tags not loaded yet, waiting before save...');
      panel.updateStatus('info', 'Loading tags...');
      await SankakuParser.waitForElement('#tag-sidebar li a.tag-link', 8000);
      const refreshedData = await parser.parse();
      if (refreshedData && refreshedData.tags && refreshedData.tags.length > 0) {
        currentParsedData.tags = refreshedData.tags;
        currentParsedData.annotation = refreshedData.annotation;
        panel.updateData({
          tags: refreshedData.tags,
          dimensions: refreshedData.dimensions
        });
      }
    }

    const data = currentParsedData;

    if (typeof BaseParser !== 'undefined' && BaseParser.isSampleImageUrl(data.imageUrl)) {
      console.warn('[BooruEagle] Original image link not found, saving a sample:', data.imageUrl);
      panel.showToast('Original not found on page — saving the reduced sample', 'warning');
    }

    // Build tags array - add parent tag if Set Parent is enabled
    // Use saveData.tags only if it has items, otherwise fall back to data.tags
    // (empty array [] is truthy, so we must check length explicitly)
    let finalTags = (saveData.tags && saveData.tags.length > 0) ? saveData.tags : (data.tags || []);
    if (saveData.setParentEnabled && saveData.lockedParentId) {
      finalTags = [`parent:${saveData.lockedParentId}`, ...finalTags];
      console.log('[BooruEagle] Added parent tag:', saveData.lockedParentId);
    }
    
    // Generate unique task ID for this save
    const taskId = `task-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    currentTaskId = taskId;
    pendingPostSaveClose = saveData.postSaveEnabled || false;
    
    // Determine image title based on settings
    const namingFormat = window.extensionSettings?.fileNameFormat || 'postId';
    let chosenName = data.postId ? `post_${data.postId}` : undefined;
    if (namingFormat === 'original' && data.imageUrl) {
      const origName = extractOriginalFilename(data.imageUrl);
      if (origName) {
        chosenName = origName;
      }
    }

    // Refresh annotation according to current parseNotes setting
    let finalAnnotation = undefined;
    if (window.extensionSettings?.parseNotes !== false) {
      finalAnnotation = data.annotation || (typeof parser.getAnnotation === 'function' ? parser.getAnnotation() : undefined) || undefined;
    }

    // Build save data for the queue
    const saveDataForQueue = {
      taskId,  // Include taskId for tracking
      tags: finalTags,
      name: chosenName,
      website: data.pageUrl || data.sourceUrl || '',
      annotation: finalAnnotation,  // Pass notes/about from parser (rule34 / rule34video)
      referer: data.pageUrl,
      site: data.site,
      postId: data.postId,
      postSaveEnabled: saveData.postSaveEnabled || false
    };

    // Gelbooru: use queue with useUrlDirect flag (Eagle downloads URL, no CORS)
    // This ensures gelbooru saves are in the same queue as other sites
    if (data.site === 'gelbooru.com' || window.location.hostname.includes('gelbooru')) {
      console.log('[BooruEagle] Gelbooru detected - using queue with URL direct');
      panel.updateStatus('info', 'Downloading image...');
      panel.showToast('Downloading original image...', 'info');
      
      // Mark as URL direct (skip download, Eagle will fetch URL)
      saveDataForQueue.useUrlDirect = true;
      
      try {
        const queueResult = await chrome.runtime.sendMessage({
          action: 'enqueueDownload',
          data: {
            taskId,
            url: data.imageUrl,
            referer: data.pageUrl,
            saveData: saveDataForQueue
          }
        });
        
        if (queueResult?.queued) {
          console.log(`[BooruEagle] Enqueued: ${taskId} (position: ${queueResult.position})`);
          panel.updateStatus('info', `Queue #${queueResult.position}`);
        } else {
          throw new Error(queueResult?.error || 'Failed to enqueue');
        }
      } catch (error) {
        console.error('[BooruEagle] Enqueue failed:', error);
        panel.updateStatus('error', 'Queue failed');
        panel.showToast(`Queue error: ${error.message}`, 'error');
        reenableSaveButton(panel);
      }
      return;
    }
    
    // Standard flow: enqueue download+save via background worker
    panel.updateStatus('info', 'Downloading image...');
    panel.showToast('Downloading original image...', 'info');
    
    try {
      const queueResult = await chrome.runtime.sendMessage({
        action: 'enqueueDownload',
        data: {
          taskId,
          url: data.imageUrl,
          referer: data.pageUrl,
          saveData: saveDataForQueue
        }
      });
      
      if (queueResult?.queued) {
        console.log(`[BooruEagle] Enqueued: ${taskId} (position: ${queueResult.position})`);
        panel.updateStatus('info', `Queue #${queueResult.position}`);
      } else {
        throw new Error(queueResult?.error || 'Failed to enqueue');
      }
    } catch (error) {
      console.error('[BooruEagle] Enqueue failed:', error);
      panel.updateStatus('error', 'Queue failed');
      panel.showToast(`Queue error: ${error.message}`, 'error');
      reenableSaveButton(panel);
    }
  }

  /**
   * Handle save result from background queue
   * Called when the background worker finishes processing this tab's save request
   * @param {Object} result - { taskId, success, error, data }
   */
  function handleSaveResult(result) {
    const { taskId, success, error, postSaveEnabled } = result;
    
    // Ignore results for tasks that are no longer current
    if (taskId !== currentTaskId) {
      console.log('[BooruEagle] Ignoring stale result for task:', taskId);
      return;
    }
    
    currentTaskId = null;
    
    if (success) {
      console.log('[BooruEagle] Save completed successfully');
      currentPanel?.setCollectedState(true);
      currentPanel?.updateStatus('success', 'Saved to Eagle!');
      currentPanel?.showToast('Image saved to Eagle successfully!', 'success');
      
      // Handle post-save action: close tab after successful save
      // Use per-message postSaveEnabled instead of global flag
      if (postSaveEnabled) {
        console.log('[BooruEagle] Post-Save enabled: closing tab in 1s...');
        currentPanel?.showToast('Closing tab in 1 second...', 'info');
        
        setTimeout(() => {
          try {
            chrome.runtime.sendMessage({ action: 'closeCurrentTab' });
          } catch (e) {
            console.warn('[BooruEagle] Could not send closeCurrentTab:', e);
          }
        }, TIMEOUTS.POST_SAVE_CLOSE);
      }
    } else {
      console.error('[BooruEagle] Save failed:', error);
      currentPanel?.updateStatus('error', 'Save failed');
      currentPanel?.showToast(`Save failed: ${error || 'Unknown error'}`, 'error');
    }
    
    // Re-enable save button
    reenableSaveButton(currentPanel);
  }

  /**
   * Re-enable the save button after save attempt
   * @param {BooruEaglePanel} panel - The panel instance
   */
  function reenableSaveButton(panel) {
    if (panel) {
      panel.resetSaveButton();
    }
  }

  // ==================== HOTKEY ACTIONS ====================

  /**
   * Keyboard event handler for custom hotkeys
   * @param {KeyboardEvent} e
   */
  function handleKeyDown(e) {
    // Don't trigger hotkeys if user is typing in an input/textarea
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName) || e.target.isContentEditable) {
      return;
    }

    const combo = formatKeyCombo(e);
    if (!combo) return;

    // Map combo to action
    let actionType = null;
    if (combo === customHotkeys['hotkey-save']) actionType = 'triggerSave';
    else if (combo === customHotkeys['hotkey-parent']) actionType = 'triggerSetParent';
    else if (combo === customHotkeys['hotkey-stop']) actionType = 'triggerStop';
    else if (combo === customHotkeys['hotkey-postsave']) actionType = 'triggerPostSave';

    if (actionType) {
      console.log('[BooruEagle] Custom hotkey triggered:', combo, '->', actionType);
      e.preventDefault();
      e.stopPropagation();
      handleHotkeyAction(actionType, currentParser, currentPanel);
    }
  }

  /**
   * Format key combination for comparison
   * Must match the format used in popup/popup.js
   */
  function formatKeyCombo(e) {
    const parts = [];
    if (e.ctrlKey) parts.push('Ctrl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    if (e.metaKey) parts.push('Meta');

    if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return null;

    let mainKey = e.key;
    if (mainKey.length === 1) {
      mainKey = mainKey.toUpperCase();
    } else if (mainKey === ' ') {
      mainKey = 'Space';
    } else if (mainKey === 'Escape') {
      mainKey = 'Esc';
    } else if (mainKey === 'Delete') {
      mainKey = 'Del';
    } else if (mainKey === 'Backspace') {
      mainKey = 'Bksp';
    } else if (mainKey === 'ArrowUp') {
      mainKey = '↑';
    } else if (mainKey === 'ArrowDown') {
      mainKey = '↓';
    } else if (mainKey === 'ArrowLeft') {
      mainKey = '←';
    } else if (mainKey === 'ArrowRight') {
      mainKey = '→';
    }

    parts.push(mainKey);
    return parts.join('+');
  }

  /**
   * Handle hotkey action from background or popup
   * Triggers the same visual effects as clicking the buttons
   * @param {string} type - Action type
   * @param {BaseParser} parser - The site parser
   * @param {BooruEaglePanel} panel - The panel instance
   */
  function handleHotkeyAction(type, parser, panel) {
    console.log('[BooruEagle] Hotkey action:', type);
    
    switch (type) {
      case 'triggerSave':
        // Trigger save button click visually
        const saveBtn = panel.panel?.querySelector('#panel-save-btn');
        if (saveBtn && !saveBtn.disabled) {
          saveBtn.click();
          // Visual feedback
          saveBtn.classList.add('active');
          setTimeout(() => saveBtn.classList.remove('active'), 200);
        }
        break;
        
      case 'triggerSetParent':
        // Call the panel method directly instead of simulating click
        if (panel && typeof panel.onSetParentClick === 'function') {
          panel.onSetParentClick();
        } else {
          // Fallback: try clicking the button
          const parentBtn = panel.panel?.querySelector('#panel-set-parent-btn');
          if (parentBtn) {
            parentBtn.click();
          }
        }
        break;
        
      case 'triggerStop':
        // Trigger stop button
        const stopBtn = panel.panel?.querySelector('#panel-stop-btn');
        if (stopBtn && !stopBtn.disabled) {
          stopBtn.click();
          // Visual feedback
          stopBtn.classList.add('active');
          setTimeout(() => stopBtn.classList.remove('active'), 200);
        }
        break;
        
      case 'triggerPostSave':
        // Trigger post-save toggle
        if (panel && typeof panel.onPostSaveClick === 'function') {
          panel.onPostSaveClick();
          
          // Visual feedback
          const postSaveBtn = panel.panel?.querySelector('#panel-post-save-btn');
          if (postSaveBtn) {
            postSaveBtn.classList.add('active-flash');
            setTimeout(() => postSaveBtn.classList.remove('active-flash'), 200);
          }
        }
        break;
        
      default:
        console.warn('[BooruEagle] Unknown hotkey action:', type);
    }
  }

  // ==================== SPA NAVIGATION ====================

  /**
   * Wait for DOM to be ready then initialize
   */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Sankaku and other sites use client-side routing (SPA).
  // Detect URL changes and re-initialize the parser.
  
  let lastUrl = window.location.href;
  let initTimeout = null;
  let isInitializing = false;
  
  const cleanupAndReinit = () => {
    if (isInitializing) return;
    isInitializing = true;

    // Clean up old panel (removes DOM + storage listener)
    if (currentPanel) {
      currentPanel.close();
      currentPanel = null;
      console.log('[BooruEagle] Closed old panel');
    }

    // Clean up old main page buttons (disconnects observer)
    if (mainPageButtons) {
      mainPageButtons.destroy();
      mainPageButtons = null;
      console.log('[BooruEagle] Destroyed old main page buttons');
    }

    // Clean up old queue panel (removes DOM element)
    if (queuePanel) {
      queuePanel.close();
      queuePanel = null;
      console.log('[BooruEagle] Closed old queue panel');
    }

    // Clean up micro-fixes
    if (microFixes) {
      microFixes.destroy();
      microFixes = null;
      console.log('[BooruEagle] Destroyed old micro-fixes');
    }

    // Reset state
    currentParsedData = null;
    currentParser = null;

    // Clear parser caches (register data from previous page)
    window._konachanRegisterData = undefined;
    window._yandereRegisterData = undefined;

    // Re-initialize
    Promise.resolve(init()).finally(() => {
      isInitializing = false;
    });
  };

  const handleUrlChange = () => {
    if (initTimeout) clearTimeout(initTimeout);

    initTimeout = setTimeout(() => {
      const newUrl = window.location.href;
      if (newUrl !== lastUrl) {
        console.log('[BooruEagle] URL changed:', lastUrl, '->', newUrl);
        lastUrl = newUrl;
        cleanupAndReinit();
      }
    }, TIMEOUTS.URL_CHANGE_DEBOUNCE);
  };

  const observeUrlChanges = () => {
    window.addEventListener('popstate', handleUrlChange);
    window.addEventListener('hashchange', handleUrlChange);
    
    // Modern Navigation API catches Main-World pushState/replaceState across isolated worlds
    if (window.navigation && typeof window.navigation.addEventListener === 'function') {
      window.navigation.addEventListener('navigate', () => {
        handleUrlChange();
      });
    }

    const originalPushState = history.pushState;
    history.pushState = function(...args) {
      originalPushState.apply(this, args);
      handleUrlChange();
    };
    
    const originalReplaceState = history.replaceState;
    history.replaceState = function(...args) {
      originalReplaceState.apply(this, args);
      handleUrlChange();
    };

    // Fallback watcher for SPAs (like Sankaku) that navigate in Main World
    // or replace document.body asynchronously after URL change (wiping out #booru-eagle-panel
    // or restoring dead cached DOM snapshots on Back button)
    setInterval(() => {
      if (window.location.href !== lastUrl) {
        handleUrlChange();
        return;
      }
      // Remove any phantom/cached panels restored by SPA history cache (e.g. Sankaku Back button)
      if (currentPanel && currentPanel.panel) {
        document.querySelectorAll('#booru-eagle-panel').forEach(el => {
          if (el !== currentPanel.panel) {
            el.remove();
          }
        });
      }
      if (queuePanel && queuePanel.panel) {
        document.querySelectorAll('#booru-eagle-queue-panel').forEach(el => {
          if (el !== queuePanel.panel) {
            el.remove();
          }
        });
      }
      // If the site's SPA router replaced document.body and detached our panel from DOM
      if (!isInitializing && currentPanel && currentPanel.panel && !currentPanel.panel.isConnected && document.body) {
        console.log('[BooruEagle] Panel detached from DOM by SPA navigation, restoring...');
        cleanupAndReinit();
      }
    }, 350);
  };
  
  observeUrlChanges();
  console.log('[BooruEagle] SPA navigation monitoring enabled');
})();