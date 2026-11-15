"use strict";

// High-level participant procedure. This layer renders consent/instruction/
// questionnaire pages and calls window.SUBT.experimentController for robot
// trials. The ROS runner remains the lower-level trial executor.
(function () {
  var cfg = (window.SUBT && window.SUBT.studyFlow) || {};
  if (!cfg.enabled) return;
  var aborted = false;
  var textCache = {};
  var mostRecentTrialSetCount = 10;
  var cumulativeWhackamoleScore = 0;

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function initWhenReady() {
    if (!(window.SUBT && window.SUBT.experimentController)) {
      setTimeout(initWhenReady, 100);
      return;
    }
    start().catch(function (err) {
      console.error("study flow failed", err);
      showRawPage("<h1>Study Flow Error</h1><p>" + escapeHtml(String(err)) + "</p>", "Close");
    });
  }

  function flowPath() {
    var qp = new URLSearchParams(location.search);
    var fromUrl = qp.get("flow");
    if (fromUrl && fromUrl !== "off") return "study_flows/" + fromUrl.replace(/\.json$/, "") + ".json";
    return cfg.flowFile || "study_flows/operator_readiness_pilot.json";
  }

  function conditionOrder(flow) {
    var qp = new URLSearchParams(location.search);
    var raw = qp.get("condition_order") || qp.get("order") || "";
    var order = raw ? raw.split(/[,\s-]+/).join("").toUpperCase().split("") : null;
    if (!order || order.length < 2) order = cfg.conditionOrder || flow.defaultConditionOrder || ["D", "R"];
    return order.map(function (c) { return c.toUpperCase(); }).filter(function (c) {
      return c === "D" || c === "R" || c === "W";
    });
  }

  function getCondition(order, slot) {
    return order[Math.max(0, slot - 1)] || order[0] || "D";
  }

  function reportWhenReadySliderEnabled() {
    return cfg.reportWhenReadySliderEnabled === true;
  }

  function contentForCondition(prefix, condition) {
    return "content/" + prefix + "_" + condition.toLowerCase() + (prefix === "task" ? "_intro" : "_instructions") + ".html";
  }

  function fetchText(path) {
    if (!textCache[path]) {
      textCache[path] = fetch(path, { cache: "no-store" }).then(function (r) {
        if (!r.ok) throw new Error("Could not load " + path + " (" + r.status + ")");
        return r.text();
      });
    }
    return textCache[path];
  }

  function preloadImage(path) {
    var img = new Image();
    img.src = path;
  }

  function preloadVideo(path) {
    var video = document.createElement("video");
    video.preload = "auto";
    video.muted = true;
    video.src = path;
    try { video.load(); } catch (e) {}
  }

  function preloadFlowContent(flow) {
    var paths = {};
    (flow.steps || []).forEach(function (step) {
      if (step.content) paths[step.content] = true;
    });
    ["D", "R", "W"].forEach(function (condition) {
      paths[contentForCondition("task", condition)] = true;
      paths[contentForCondition("set", condition)] = true;
    });
    Object.keys(paths).forEach(function (path) {
      fetchText(path).catch(function (err) {
        console.warn("study-flow preload failed", path, err);
      });
    });
    preloadImage("assets/instructions/whackamole_preview.png");
    preloadImage("assets/instructions/RobotDrivingTask.png");
    preloadImage("assets/instructions/YourRobotDrivingTask.png");
    preloadImage("assets/instructions/joystick_preview.png");
    preloadVideo("assets/instructions/RobotConsoleLoop.mp4");
    preloadVideo("assets/instructions/ReportConditionTraining.mp4");
  }

  function fetchJson(path) {
    return fetch(path, { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("Could not load " + path + " (" + r.status + ")");
      return r.json();
    });
  }

  function ensureShell() {
    var shell = $(".subt-flow-shell");
    if (shell) return shell;
    shell = document.createElement("div");
    shell.className = "subt-flow-shell";
    shell.innerHTML = '<div class="subt-flow-panel"></div>';
    document.body.appendChild(shell);
    return shell;
  }

  function panel() { return $(".subt-flow-panel", ensureShell()); }

  function hideShell() {
    var shell = $(".subt-flow-shell");
    if (shell) shell.style.display = "none";
  }

  function abortFlow() {
    aborted = true;
    var shell = $(".subt-flow-shell");
    if (shell) {
      try { shell.remove(); } catch (e) { shell.style.display = "none"; }
    }
  }

  function showShell() {
    ensureShell().style.display = "flex";
  }

  function applyVariant(root, variant) {
    if (!variant) return;
    $all("[data-variant]", root).forEach(function (el) {
      el.style.display = el.getAttribute("data-variant") === variant ? "" : "none";
    });
  }

  // Broker + participant from URL params (broker sets them when redirecting
  // to the sim). Both required for /collect; without them we log-only.
  function collectContext() {
    var qp = new URLSearchParams(location.search);
    return {
      brokerUrl: (qp.get("broker") || "").replace(/\/$/, ""),
      pid: qp.get("pid") || "",
    };
  }

  function collectData(kind, data, trialNumber) {
    console.log("study-flow data", kind || "(no-kind)", data);
    // Persist to broker/data/<PID>/responses.jsonl. Best-effort: a POST failure
    // (broker down, network hiccup) never blocks flow progression -- the
    // console.log above is the local fallback log.
    var ctx = collectContext();
    if (ctx.brokerUrl && ctx.pid) {
      var payload = { kind: kind || "unknown" };
      var ec = window.SUBT && window.SUBT.experimentController;
      if (trialNumber != null) payload.trial = trialNumber;
      else if (ec && typeof ec.currentTrial === "function") payload.trial = ec.currentTrial();
      Object.keys(data).forEach(function (k) { payload[k] = data[k]; });
      fetch(ctx.brokerUrl + "/collect?pid=" + encodeURIComponent(ctx.pid), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }).catch(function (e) { console.warn("collect POST failed", e); });
    }
    return data;
  }

  function collectFields(root, kind) {
    var data = {};
    $all("input, textarea, select", root).forEach(function (el) {
      if (!el.name) return;
      if ((el.type === "radio" || el.type === "checkbox") && !el.checked) return;
      data[el.name] = el.type === "checkbox" ? !!el.checked : el.value;
    });
    return collectData(kind, data);
  }

  function wireConditionalFields(root) {
    $all("[data-show-if]", root).forEach(function (el) {
      var spec = el.getAttribute("data-show-if") || "";
      var parts = spec.split(":");
      if (parts.length !== 2) return;
      var name = parts[0];
      var accepted = parts[1].split(",").map(function (s) { return s.trim(); });
      var sync = function () {
        var checked = $('input[name="' + name + '"]:checked', root);
        var show = checked && accepted.indexOf(checked.value) >= 0;
        el.style.visibility = show ? "" : "hidden";
        el.style.pointerEvents = show ? "" : "none";
        el.setAttribute("aria-hidden", show ? "false" : "true");
        $all("input, textarea, select", el).forEach(function (field) {
          field.disabled = !show;
        });
        if (!show) {
          $all("input, textarea, select", el).forEach(function (field) {
            if (field.type === "radio" || field.type === "checkbox") field.checked = false;
            else field.value = "";
          });
        }
      };
      $all('input[name="' + name + '"]', root).forEach(function (input) {
        input.addEventListener("change", sync);
      });
      sync();
    });
  }

  function wireRangeTouchValidation(root) {
    $all('input[type="range"]', root).forEach(function (slider) {
      slider.dataset.touched = "false";
      var markTouched = function () {
        slider.dataset.touched = "true";
        slider.removeAttribute("aria-invalid");
        var question = slider.closest(".subt-flow-question");
        if (question) question.classList.remove("subt-flow-question-missing");
        if (!$all('input[type="range"][data-touched="false"]', root).length) {
          var message = $(".subt-flow-validation", root);
          if (message) message.remove();
        }
      };
      ["pointerdown", "mousedown", "touchstart", "keydown", "input", "change"].forEach(function (eventName) {
        slider.addEventListener(eventName, markTouched, { passive: true });
      });
    });
  }

  function validateTouchedRanges(root) {
    var missing = $all('input[type="range"][data-touched="false"]', root);
    if (!missing.length) return true;

    missing.forEach(function (slider) {
      slider.setAttribute("aria-invalid", "true");
      var question = slider.closest(".subt-flow-question");
      if (question) question.classList.add("subt-flow-question-missing");
    });
    var message = $(".subt-flow-validation", root);
    if (!message) {
      message = document.createElement("p");
      message.className = "subt-flow-validation";
      message.setAttribute("role", "alert");
      message.textContent = "Please revisit the highlighted questions and touch each slider before continuing.";
      var actions = $(".subt-flow-actions", root);
      root.insertBefore(message, actions || null);
    }
    missing[0].focus();
    missing[0].scrollIntoView({ behavior: "smooth", block: "center" });
    return false;
  }

  function wireConsent(root) {
    var agree = $("[data-flow-consent]", root);
    var proceed = $('[data-flow-action="proceed"]', root);
    var exit = $('[data-flow-action="exit"]', root);
    if (agree && proceed) {
      var syncProceed = function () { proceed.disabled = !agree.checked; };
      syncProceed();
      agree.addEventListener("input", syncProceed);
      agree.addEventListener("change", syncProceed);
      agree.addEventListener("click", function () { setTimeout(syncProceed, 0); });
    }
    if (exit) exit.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      abortFlow();
      window.SUBT.experimentController.exitStudy();
    });
  }

  function renderHtml(html, opts) {
    opts = opts || {};
    setViewerActive(false);
    showShell();
    panel().innerHTML = html;
    if (opts.taskNumber) {
      $all("[data-task-number]", panel()).forEach(function (el) {
        el.textContent = String(opts.taskNumber);
      });
    }
    if (opts.setTrialCount) {
      $all("[data-set-trial-count]", panel()).forEach(function (el) {
        el.textContent = String(opts.setTrialCount);
      });
      $all("[data-set-trial-count-max]", panel()).forEach(function (el) {
        el.max = String(opts.setTrialCount);
      });
    }
    applyVariant(panel(), opts.variant);
    wireConditionalFields(panel());
    wireConsent(panel());
    wireRangeTouchValidation(panel());
    return panel();
  }

  function showContent(path, opts) {
    opts = opts || {};
    return fetchText(path).then(function (html) {
      var root = renderHtml(html, opts);
      return new Promise(function (resolve) {
        var actions = $(".subt-flow-actions", root);
        if (!actions) {
          actions = document.createElement("div");
          actions.className = "subt-flow-actions";
          root.appendChild(actions);
        }
        if (opts.requiresConsent) {
          var proceed = $('[data-flow-action="proceed"]', root);
          if (proceed) {
            proceed.addEventListener("click", function () {
              if (aborted) return;
              if (!validateTouchedRanges(root)) return;
              var agree = $("[data-flow-consent]", root);
              if (agree && !agree.checked) return;
              collectFields(root, opts.collect || "consent");
              resolve();
            });
          }
          return;
        }
        var next = document.createElement("button");
        next.type = "button";
        next.textContent = opts.buttonLabel || "Next";
        actions.appendChild(next);
        next.addEventListener("click", function () {
          if (aborted) return;
          if (!validateTouchedRanges(root)) return;
          if (opts.collect) collectFields(root, opts.collect);
          resolve();
        });
      });
    });
  }

  function setViewerActive(active) {
    if (window.SUBT && typeof window.SUBT.setViewerActive === "function") {
      window.SUBT.setViewerActive(active);
    } else if (window.SUBT) {
      window.SUBT.viewerActive = !!active;
    }
  }

  function activateViewer() {
    setViewerActive(true);
    return new Promise(function (resolve) {
      if (window.SUBT && typeof window.SUBT.onViewerReady === "function") {
        window.SUBT.onViewerReady(resolve, 5000);
      } else {
        resolve();
      }
    });
  }

  function hideExperimentOverlay() {
    if (window.SUBT && window.SUBT.experimentController &&
        typeof window.SUBT.experimentController.hideOverlay === "function") {
      window.SUBT.experimentController.hideOverlay();
    }
  }

  function waitForRobotReady(opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      if (!(window.SUBT && window.SUBT.experimentController)) return resolve();
      if (opts.condition && typeof window.SUBT.experimentController.prepareCondition === "function") {
        window.SUBT.experimentController.prepareCondition(opts.condition);
      }
      if (window.SUBT.experimentController.isReady()) return resolve();
      // Silent: caller (e.g. runTrialSet's parallel path) is showing its own
      // coverage (the whackamole). Skipping this overlay avoids the stale
      // "Preparing simulation..." leaking through when the whackamole ends.
      if (!opts.silent) {
        window.SUBT.experimentController.showOverlay("Preparing simulation...");
      }
      window.SUBT.experimentController.onReady(resolve);
    });
  }

  function showRawPage(html, buttonLabel) {
    renderHtml('<section class="subt-flow-page">' + html + '</section>');
    return new Promise(function (resolve) {
      var actions = document.createElement("div");
      actions.className = "subt-flow-actions";
      var next = document.createElement("button");
      next.type = "button";
      next.textContent = buttonLabel || "Next";
      actions.appendChild(next);
      panel().appendChild(actions);
      next.addEventListener("click", function () {
        if (aborted) return;
        resolve();
      });
    });
  }

  function whackamolePractice() {
    setViewerActive(false);
    hideShell();
    return new Promise(function (resolve) {
      if (window.SUBT && typeof window.SUBT.showMinigame === "function") {
        window.SUBT.showMinigame(resolve, {
          doneLabel: "Continue", allowEarlyEnd: true,
          durationMs: 15000, practiceChoice: true,
        });
      } else {
        showRawPage("<h1>Practice Skipped</h1><p>The whack-a-mole game is not loaded.</p>", "Continue")
          .then(resolve);
      }
    });
  }

  // Debug fast-forward: set via subt_config.js `experiment.debugFast` OR the
  // `?debug=1` URL param. Skips consent/instruction/questionnaire steps,
  // skips both practices, and clamps whackamole rounds to 1.5s.
  function debugMode() {
    var expCfg = (window.SUBT && window.SUBT.experiment) || {};
    var qp = new URLSearchParams(location.search);
    return !!(expCfg.debugFast || qp.get("debug") === "1");
  }
  // Expose so other files (subt_replay.js, subt_draw_replay.js) can gate
  // debug-only UI without recomputing the URL/config check.
  window.SUBT = window.SUBT || {};
  window.SUBT.isDebugMode = debugMode;
  console.log("[study-flow] debugMode:", debugMode(), "url:", location.search);

  function trialWhackamoleOptions(trialNumber) {
    var expCfg = (window.SUBT && window.SUBT.experiment) || {};
    var qp = new URLSearchParams(location.search);
    var durationMs = expCfg.whackamoleDebugDurationMs;
    if (qp.has("whackamole_seconds")) {
      durationMs = Number(qp.get("whackamole_seconds")) * 1000;
    }
    if (debugMode() && durationMs == null) durationMs = 1500;    // fast default
    var opts = { seed: "operator-readiness-trial-" + String(trialNumber) };
    if (durationMs != null && isFinite(durationMs)) {
      opts.durationMs = Math.max(0, durationMs);
    }
    return opts;
  }

  function formatSeconds(t) {
    t = Math.max(0, Number(t) || 0);
    return t.toFixed(1) + " s";
  }

  // Trial counter, rendered into the blue app bar. Numbering is per SET, not
  // across the whole study: the participant is introduced to one set at a
  // time, so "Trial 3 of 5" is the position they can actually place
  // themselves in -- a running 1..10 across both sets wouldn't match the set
  // they were just given instructions for.
  var progressEl = null;

  function progressBanner() {
    if (progressEl) return progressEl;
    progressEl = document.createElement("span");
    progressEl.className = "subt-flow-progress";
    // Lives in the MDL header row so it sits inside the blue bar and moves
    // with it. Falls back to the body if the layout chrome isn't there.
    var row = $(".mdl-layout__header-row");
    (row || document.body).appendChild(progressEl);
    return progressEl;
  }

  function showTrialProgress(n, count) {
    var el = progressBanner();
    el.textContent = count > 0 ? "Trial " + n + " of " + count : "Trial " + n;
    el.style.display = "";
  }

  function hideTrialProgress() {
    if (progressEl) progressEl.style.display = "none";
  }

  function wireReportTimeWidget(root) {
    var input = $("#reported-ready-time", root);
    var output = $("#reported-ready-time-output", root);
    if (!input || !output) return;
    var update = function () { output.textContent = formatSeconds(input.value); };
    input.addEventListener("input", update);
    update();
  }

  function showReportWhenReadyQuestion(maxSeconds) {
    maxSeconds = Math.max(1, Number(maxSeconds) || 30);
    var maxLabel = formatSeconds(maxSeconds);
    return new Promise(function (resolve) {
      renderHtml(
        '<section class="subt-flow-page">' +
        '<h1>Report When Ready</h1>' +
        '<p>Set the slider to the time when you would have felt ready to take over.</p>' +
        '<div class="subt-flow-question subt-flow-report-time">' +
        '<label for="reported-ready-time">Reported ready time</label>' +
        '<output id="reported-ready-time-output" for="reported-ready-time">' + maxLabel + '</output>' +
        '<input id="reported-ready-time" name="reported_ready_time" type="range" min="0" max="' + maxSeconds.toFixed(1) + '" step="0.1" value="' + maxSeconds.toFixed(1) + '">' +
        '<div class="subt-flow-scale-labels"><span>0.0 s</span><span>' + maxLabel + '</span></div>' +
        '</div>' +
        '</section>'
      );
      wireReportTimeWidget(panel());
      var actions = document.createElement("div");
      actions.className = "subt-flow-actions";
      var next = document.createElement("button");
      next.type = "button";
      next.textContent = "Next";
      actions.appendChild(next);
      panel().appendChild(actions);
      next.addEventListener("click", function () {
        collectFields(panel(), "report_ready");
        resolve();
      });
    });
  }

  function waitForTrialButton(label, hidden) {
    return new Promise(function (resolve) {
      var btn = document.createElement("button");
      btn.className = "subt-flow-button";
      btn.type = "button";
      btn.textContent = label;
      if (hidden) btn.style.display = "none";
      btn.style.position = "fixed";
      btn.style.right = "24px";
      btn.style.bottom = "24px";
      btn.style.zIndex = "999999";
      document.body.appendChild(btn);
      btn.addEventListener("click", function () {
        btn.disabled = true;
        try { btn.remove(); } catch (e) {}
        resolve();
      });
    });
  }

  function issueQuestions() {
    return showContent("content/trial_issue_questions.html", { collect: "trial_issue" });
  }

  function waitForDriveOutcome(startedAtMs) {
    return new Promise(function (resolve) {
      var controller = window.SUBT.experimentController;
      var timer = setInterval(function () {
        var timeLimitSec = controller.trialTimeLimitSec();
        var goalToleranceM = controller.goalToleranceM();
        var pose = window.SUBT.robotPose;
        var goal = window.SUBT.compassGoal;
        if (pose && goal && pose.receivedAtMs >= startedAtMs) {
          var dx = Number(pose.x) - Number(goal.x);
          var dy = Number(pose.y) - Number(goal.y);
          if (Math.hypot(dx, dy) <= goalToleranceM) {
            clearInterval(timer);
            resolve({ message: "Goal Reached!", outcome: "goal_reached" });
            return;
          }
        }
        if ((Date.now() - startedAtMs) / 1000 >= timeLimitSec) {
          clearInterval(timer);
          resolve({ message: "Time's up!", outcome: "timed_out" });
        }
      }, 100);
    });
  }

  function showDriveOutcome(result) {
    var controller = window.SUBT.experimentController;
    if (typeof window.SUBT.setJoystickManual === "function") {
      window.SUBT.setJoystickManual(false);
    }
    controller.setJoystickVisible(false);
    controller.showOverlay(result.message, "");
    return new Promise(function (resolve) { setTimeout(resolve, 1000); });
  }

  // onSetupDone (optional): fires when the sim setup phase completes (readiness
  // + viewer activation + startTrial's done). Used by runTrialSet to keep the
  // whackamole overlay up until the real sim is ready, so the participant
  // never sees a "Starting trial N" gap. When provided, the readiness overlay
  // and startTrial's own overlay are both suppressed (whackamole is covering).
  function runRobotTrial(condition, label, onSetupDone) {
    var silent = typeof onSetupDone === "function";
    return waitForRobotReady({ silent: silent, condition: condition }).then(function () { return new Promise(function (resolve, reject) {
      hideShell();
      activateViewer().then(function () {
        window.SUBT.experimentController.startTrial({ condition: condition, noOverlay: silent,
          deferStart: silent, onError: reject }, function () {
          function beginParticipantTrial() {
            var lastElapsed = 0;
            var finished = condition === "D"
              ? waitForDriveOutcome(Date.now())
              : waitForTrialButton(
                  condition === "R" ? "Submit" : "End Robot Trial",
                  condition === "W"
                ).then(function () {
                  return { outcome: "submitted" };
                });
            finished.then(function (result) {
              lastElapsed = window.SUBT.experimentController.trialElapsedSimSec();
              var outcomeDelay = condition === "D" ? showDriveOutcome(result) : Promise.resolve();
              outcomeDelay.then(function () {
                hideShell();
                window.SUBT.experimentController.stopTrial(function () {
                setViewerActive(false);
                hideExperimentOverlay();
                var elapsed = window.SUBT.experimentController.trialElapsedSimSec() || lastElapsed;
                var afterStop = condition === "R" && reportWhenReadySliderEnabled()
                  ? showReportWhenReadyQuestion(elapsed)
                  : Promise.resolve();
                afterStop.then(issueQuestions).then(resolve);
                });
              });
            });
          }
          if (silent) {
            onSetupDone(function () {
              return window.SUBT.experimentController.resumeTrial().then(beginParticipantTrial);
            });
          } else beginParticipantTrial();
        });
      });
    }); });
  }

  // In the video condition there is no simulator, so a "robot practice" step
  // has to be the same rehearsal through the video interface rather than a
  // live drive. The flow, its buttons and its ordering are unchanged; only the
  // medium differs, so a participant never sees a sim in a video session.
  function runVideoPractice(step) {
    window.SUBT.hideLidarMarkers = false;
    hideExperimentOverlay();
    hideShell();
    function replay(action, body) {
      return fetch("/segments/" + action, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {}),
      }).then(function (r) { return r.json(); }).then(function (result) {
        if (!result.ok) throw new Error(result.message || "Replay preparation failed");
        return result;
      });
    }
    var prepared = waitForRobotReady({ silent: true, condition: step.condition })
      .then(activateViewer).then(function () {
        var name = step.videoSegment
          || (window.SUBT.getSelectedSegment && window.SUBT.getSelectedSegment());
        if (!name) throw new Error("No practice recording is available");
        var opened = step.condition === 'W' && window.SUBT.startDrawSegment
          ? window.SUBT.startDrawSegment(name, { paused: true })
          : replay("play", { name: name, paused: true });
        return Promise.resolve(opened).then(function () { return replay("seek", { offset: 0 }); });
      }).then(function () {
        window.SUBT.trialPrepared = true;
        return window.SUBT.waitForCameraReady ? window.SUBT.waitForCameraReady() : Promise.resolve();
      });
    var setupError;
    var ready = prepared.catch(function (error) { setupError = error; });
    var covered = new Promise(function (resolve) {
      if (window.SUBT.showMinigame) {
        var opts = trialWhackamoleOptions("practice-" + step.condition);
        opts.waitFor = ready;
        window.SUBT.showMinigame(resolve, opts);
      } else ready.then(resolve);
    });
    return covered.then(function () { return ready; }).then(function () {
      if (setupError) throw setupError;
      return new Promise(function (resolve) {
        requestAnimationFrame(function () { requestAnimationFrame(resolve); });
      });
    }).then(function () { return replay("resume"); }).then(function () {
      window.SUBT.trialPrepared = false;
      if (window.SUBT.releaseCameraPreview) window.SUBT.releaseCameraPreview();
      return waitForTrialButton(step.stopLabel || "End Practice", step.condition === "W");
    }).then(function () { return replay("stop"); }).then(function () {
      setViewerActive(false);
    }).catch(function (error) {
      window.SUBT.experimentController.showOverlay("Practice could not start", error.message);
      return new Promise(function () {});
    });
  }

  function choosePracticeRepeat() {
    setViewerActive(false);
    hideExperimentOverlay();
    renderHtml('<section class="subt-flow-page"><h1>Scenario Practice Complete</h1>'
      + '<p>You can repeat the practice, starting with whack-a-mole, or continue to the real trials.</p></section>');
    return new Promise(function (resolve) {
      var actions = document.createElement("div");
      actions.className = "subt-flow-actions";
      [["Repeat Practice", true], ["Continue to Trials", false]].forEach(function (choice) {
        var button = document.createElement("button");
        button.type = "button";
        button.textContent = choice[0];
        button.addEventListener("click", function () {
          actions.querySelectorAll("button").forEach(function (b) { b.disabled = true; });
          resolve(choice[1]);
        });
        actions.appendChild(button);
      });
      panel().appendChild(actions);
    });
  }

  function runRobotPractice(step, order) {
    var condition = step.condition || getCondition(order, step.conditionSlot);
    window.SUBT.hideLidarMarkers = condition === "D" && !step.endOnOutcome;
    if (window.SUBT && window.SUBT.experimentController &&
        typeof window.SUBT.experimentController.prepareCondition === "function") {
      window.SUBT.experimentController.prepareCondition(condition);
    }
    if (condition !== "D") {
      return runVideoPractice(Object.assign({}, step, { condition: condition }));
    }
    // The first joystick practice goes directly from instructions to the
    // console. Later practice can cover preparation with whack-a-mole.
    var withMinigame = step.minigameBefore !== false;
    hideShell();
    if (!withMinigame) window.SUBT.experimentController.showOverlay("Preparing driving practice...");
    var prepared = waitForRobotReady({ silent: withMinigame, condition: condition })
      .then(activateViewer).then(function () {
        if (withMinigame) hideExperimentOverlay();
        return new Promise(function (resolve, reject) {
          var started = window.SUBT.experimentController.startTrial({
            condition: condition, isPractice: true,
            label: step.title || "Practice", goal: step.goal, takeover: step.takeover,
            noOverlay: withMinigame, deferStart: true, onError: reject,
            hideLidarMarkers: !step.endOnOutcome,
          }, resolve);
          if (!started) reject(new Error("Practice controller is not ready"));
        });
      });
    // Handle failures immediately even while the game is still on screen.
    var setupError;
    var ready = prepared.catch(function (error) { setupError = error; });
    var covered = new Promise(function (resolve) {
      if (withMinigame && window.SUBT && typeof window.SUBT.showMinigame === "function") {
        var opts = trialWhackamoleOptions("practice-" + (step.title || condition));
        opts.waitFor = ready;
        window.SUBT.showMinigame(resolve, opts);
      } else ready.then(resolve);
    });
    return covered.then(function () { return ready; }).then(function () {
      if (setupError) throw setupError;
      return new Promise(function (resolve) {
        requestAnimationFrame(function () { requestAnimationFrame(resolve); });
      });
    }).then(function () {
      return window.SUBT.experimentController.resumeTrial();
    }).then(function () {
      if (step.endOnOutcome) {
        return waitForDriveOutcome(Date.now()).then(function (result) {
          var held = window.SUBT.experimentController.holdPractice();
          return Promise.all([held, showDriveOutcome(result)])
            .then(choosePracticeRepeat);
        });
      }
      var reset = document.createElement("button");
      reset.className = "subt-flow-button";
      reset.type = "button";
      reset.textContent = "Reset Robot";
      reset.style.cssText = "position:fixed;left:24px;bottom:24px;z-index:999999";
      reset.addEventListener("click", function () {
        if (reset.disabled) return;
        reset.disabled = true;
        window.SUBT.experimentController.resetPractice().then(function () {
          reset.disabled = false;
        }).catch(function () {}); // Controller displays the reset failure.
      });
      document.body.appendChild(reset);
      return waitForTrialButton(step.stopLabel || "End Practice").then(function () {
        reset.remove();
      });
    }).then(function (repeat) {
      if (repeat === true) {
        window.SUBT.experimentController.repeatPractice();
        return runRobotPractice(step, order);
      }
      return new Promise(function (resolve) {
        window.SUBT.experimentController.stopTrial(function () {
          setViewerActive(false);
          resolve();
        });
      });
    }).catch(function (error) {
      window.SUBT.experimentController.showOverlay("Practice could not start", error.message);
      // Keep the study on this step rather than advancing after a failed setup.
      return new Promise(function () {});
    });
  }

  function runConditionTraining(flow, step, order) {
    var condition = getCondition(order, step.conditionSlot);
    var plans = (flow.conditionTraining || {})[condition] || [];
    return plans.reduce(function (p, plan) {
      return p.then(function () {
        if (plan.type === "condition_intro") {
          return showContent(contentForCondition("task", condition), {
            buttonLabel: plan.buttonLabel || "Next",
            taskNumber: step.conditionSlot,
          });
        }
        if (plan.type === "content") {
          return showContent(plan.content, { buttonLabel: plan.buttonLabel || "Next" });
        }
        return runRobotPractice({
          title: plan.title,
          condition: condition,
          stopLabel: plan.stopLabel,
          goal: plan.goal,
          takeover: plan.takeover,
          minigameBefore: plan.minigameBefore,
          endOnOutcome: plan.endOnOutcome,
        }, order);
      });
    }, Promise.resolve());
  }

  function runTrialSet(condition, count) {
    var p = Promise.resolve();
    for (var i = 0; i < count; i++) {
      (function (n) {
        p = p.then(function () {
          return new Promise(function (resolve) {
            hideShell();
            showTrialProgress(n, count);
            // Start the trial's setup NOW (in the background). runRobotTrial
            // returns a promise for the FULL trial (setup + participant end +
            // questions). It invokes onSetupDone as soon as its own setup
            // phase completes (readiness + viewer active + first pulse done).
            // The minigame stays up until both its timer runs out AND
            // onSetupDone fires -- so the "Starting trial N" overlay never
            // shows and there's no visible gap into the trial view.
            var setupDone, releaseTrial, setupError;
            var setupPromise = new Promise(function (r) { setupDone = r; });
            var trialFullPromise = runRobotTrial(condition, "Robot Trial " + n, function (release) {
              releaseTrial = release;
              setupDone();
            });
            trialFullPromise.catch(function (error) { setupError = error; setupDone(); });
            function revealAndRelease() {
              return setupPromise.then(function () {
                if (setupError) throw setupError;
                // Let removal of the full-screen minigame reach the display
                // before asking physics or bag playback to advance.
                return new Promise(function (painted) {
                  requestAnimationFrame(function () { requestAnimationFrame(painted); });
                });
              }).then(function () { return releaseTrial(); }).then(function () {
                return trialFullPromise;
              }).then(resolve).catch(function (error) {
                window.SUBT.experimentController.showOverlay("Trial could not start", error.message);
              });
            }

            if (window.SUBT && typeof window.SUBT.showMinigame === "function") {
              var current = window.SUBT.experimentController.currentTrial();
              var trialNumber = current + 1;
              var opts = trialWhackamoleOptions(trialNumber);
              opts.scoreOffset = cumulativeWhackamoleScore;
              // Debug shortens the game, but must still wait for preparation.
              opts.waitFor = setupPromise;
              window.SUBT.showMinigame(function (result) {
                result = result || { score: 0, hits: 0, misses: 0 };
                cumulativeWhackamoleScore += Number(result.score) || 0;
                collectData("whackamole_trial", {
                  condition: condition,
                  score: Number(result.score) || 0,
                  hits: Number(result.hits) || 0,
                  misses: Number(result.misses) || 0,
                  cumulative_score: cumulativeWhackamoleScore,
                }, trialNumber);
                // Minigame gone, sim visible. Wait for the participant to
                // finish the trial (end-button + stop + questions).
                revealAndRelease();
              }, opts);
            } else {
              revealAndRelease();
            }
          });
        });
      })(i + 1);
    }
    return p.then(hideTrialProgress);
  }

  function trialCountForSet(flow, setIndex, total) {
    var sets = flow.trialSets || [];
    var set = sets[setIndex - 1] || {};
    if (total > 0 && sets.length) {
      return Math.floor(total / sets.length) + (setIndex <= total % sets.length ? 1 : 0);
    }
    return set.defaultCount || 10;
  }

  function runStep(step, flow, order) {
    if (aborted) return Promise.resolve();
    var total = window.SUBT.experimentController.totalTrials();
    var fast = debugMode();
    // In debug fast-forward, skip everything that isn't a real trial. The
    // final `finish` content step is preserved so the participant is still
    // released cleanly (broker /release fires + Prolific redirect).
    if (fast) {
      var skipTypes = {
        whackamole_practice: 1,
        robot_practice: 1,
        condition_training: 1,      // driving/scenario practice per condition
        condition_intro: 1,          // task-explanation page
        set_instructions: 1,         // set intro page
      };
      if (skipTypes[step.type]) {
        console.log("[debugFast] skipping step:", step.type);
        return Promise.resolve();
      }
      if (step.type === "content" && !step.finish) {
        console.log("[debugFast] skipping content:", step.content);
        return Promise.resolve();
      }
    }
    if (step.type === "content") {
      return showContent(step.content, {
        buttonLabel: step.buttonLabel || (step.finish ? "Finish" : "Next"),
        collect: step.collect,
        requiresConsent: step.requiresConsent,
        setTrialCount: step.content === "content/set_end_questions.html" ? mostRecentTrialSetCount : null,
      }).then(function () {
        if (step.finish) window.SUBT.experimentController.finishAndRelease();
      });
    }
    if (step.type === "whackamole_practice") return whackamolePractice();
    if (step.type === "robot_practice") return runRobotPractice(step, order);
    if (step.type === "condition_training") return runConditionTraining(flow, step, order);
    if (step.type === "condition_intro") {
      var c1 = getCondition(order, step.conditionSlot);
      return showContent(contentForCondition("task", c1), { taskNumber: step.conditionSlot });
    }
    if (step.type === "set_instructions") {
      var c2 = getCondition(order, step.conditionSlot);
      return showContent(contentForCondition("set", c2), { buttonLabel: "Begin Trials" });
    }
    if (step.type === "trial_set") {
      var c3 = getCondition(order, step.conditionSlot);
      mostRecentTrialSetCount = trialCountForSet(flow, step.conditionSlot, total);
      return runTrialSet(c3, mostRecentTrialSetCount);
    }
    return Promise.resolve();
  }

  function start() {
    return fetchJson(flowPath()).then(function (flow) {
      var order = conditionOrder(flow);
      preloadFlowContent(flow);
      hideExperimentOverlay();
      return (flow.steps || []).reduce(function (p, step) {
        return p.then(function () {
          if (aborted) return Promise.resolve();
          return runStep(step, flow, order);
        });
      }, Promise.resolve());
    });
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initWhenReady);
  else initWhenReady();
})();
