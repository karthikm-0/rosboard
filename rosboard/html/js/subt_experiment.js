"use strict";

// Browser-side controller for stepping run_config_sequence.py through rosbridge.
// The study-flow layer can call startTrial()/stopTrial(); when studyFlow is
// disabled this file falls back to the old single Next button behavior.
(function () {
  var cfg = (window.SUBT && window.SUBT.experiment) || {};
  if (!cfg.enabled) return;

  function css(el, o) { for (var k in o) el.style[k] = o[k]; }

  function rosbridgeUrl() {
    var params = new URLSearchParams(location.search);
    var override = params.get("rb");
    if (override && /^wss?:\/\//.test(override)) return override;
    if (location.protocol === "https:")
      return "wss://" + location.host + (cfg.rosbridgePath || "/rosbridge");
    var jc = (window.SUBT && window.SUBT.joystick) || {};
    var port = override || (location.port
      ? (parseInt(location.port, 10) + (jc.rosbridgePortOffset || 210))
      : (jc.rosbridgePortDefault || 9090));
    return "ws://" + location.hostname + ":" + port;
  }

  function init() {
    var qp = new URLSearchParams(location.search);
    var pid = qp.get("pid") || "";
    var total = parseInt(qp.get("total") || cfg.totalTrials || 0, 10);
    var brokerUrl = qp.get("broker") || cfg.brokerUrl || "";
    var transitionMs = cfg.transitionOverlayMs || 4000;

    var ros = new ROSLIB.Ros({ url: rosbridgeUrl() });
    var advance = new ROSLIB.Topic({
      ros: ros,
      name: cfg.advanceTopic || "/experiment/advance",
      messageType: "std_msgs/msg/Empty",
    });
    var conditionTopic = new ROSLIB.Topic({
      ros: ros,
      name: cfg.conditionTopic || "/experiment/condition",
      messageType: "std_msgs/msg/String",
    });
    var clockTopic = new ROSLIB.Topic({
      ros: ros,
      name: cfg.clockTopic || "/clock",
      messageType: "rosgraph_msgs/msg/Clock",
    });
    var subsClient = new ROSLIB.Service({
      ros: ros, name: "/rosapi/subscribers",
      serviceType: "rosapi_msgs/srv/Subscribers",
    });
    var pubsClient = new ROSLIB.Service({
      ros: ros, name: "/rosapi/publishers",
      serviceType: "rosapi_msgs/srv/Publishers",
    });
    var whitelist = (window.SUBT && window.SUBT.whitelist) || [];
    var connected = false;
    var simReady = false;
    var readyCallbacks = [];
    var readyPoll = null;
    var currentTrial = 0;
    var trialActive = false;
    var trialIsPractice = false;
    var simTimeSec = null;
    var trialStartSimSec = null;
    var trialElapsedSimSec = 0;
    var preparedCondition = null;

    var btn = document.createElement("button");
    btn.id = "subt-next-btn";
    css(btn, {
      position: "fixed", right: "24px", bottom: "24px", zIndex: 999999,
      padding: "14px 22px", fontSize: "16px", fontWeight: "bold", color: "#dedede",
      background: "#3f51b5", border: "none", borderRadius: "8px", cursor: "pointer",
      boxShadow: "0 2px 6px rgba(0,0,0,0.5)", fontFamily: "sans-serif",
      userSelect: "none"
    });
    btn.textContent = cfg.startLabel || "Start";
    btn.disabled = true;
    btn.style.opacity = "0.5";
    btn.style.cursor = "not-allowed";

    var lbl = document.createElement("div");
    css(lbl, {
      position: "fixed", right: "24px", bottom: "70px", fontSize: "11px",
      color: "#ffa726", fontFamily: "sans-serif", zIndex: 99999
    });
    function setLabel(t, c) { lbl.textContent = "experiment: " + t; lbl.style.color = c; }
    setLabel("connecting...", "#ffa726");

    var trialLbl = document.createElement("div");
    css(trialLbl, {
      position: "fixed", top: "16px", right: "16px", zIndex: 99999,
      padding: "8px 14px", fontSize: "14px", fontWeight: "bold",
      color: "#dedede", background: "rgba(0,0,0,0.6)", borderRadius: "6px",
      fontFamily: "sans-serif", userSelect: "none"
    });
    document.body.appendChild(trialLbl);
    function setTrialLabel(n) {
      if (n <= 0) trialLbl.textContent = total > 0 ? "Ready · " + total + " trials" : "Ready";
      else if (total > 0 && n > total) trialLbl.textContent = "Study complete";
      else trialLbl.textContent = total > 0 ? "Trial " + n + " / " + total : "Trial " + n;
    }
    setTrialLabel(0);

    var overlay = document.createElement("div");
    css(overlay, {
      position: "fixed", inset: "0", zIndex: "2147483647",
      background: "rgba(0,0,0,0.92)", color: "#dedede",
      display: "flex", flexDirection: "column",
      alignItems: "center", justifyContent: "center",
      fontFamily: "sans-serif"
    });
    var overlayTitle = document.createElement("div");
    css(overlayTitle, { fontSize: "28px", fontWeight: "bold", marginBottom: "16px" });
    var overlaySub = document.createElement("div");
    css(overlaySub, { fontSize: "14px", color: "#ffa726" });
    overlay.appendChild(overlayTitle);
    overlay.appendChild(overlaySub);
    document.body.appendChild(overlay);
    function showOverlay(title, sub) {
      overlayTitle.textContent = title;
      overlaySub.textContent = sub === undefined
        ? "Please wait - do not close this tab"
        : sub;
      overlay.style.display = "flex";
    }
    function hideOverlay() { overlay.style.display = "none"; }
    if (window.SUBT.studyFlow && window.SUBT.studyFlow.enabled) hideOverlay();
    else showOverlay("Preparing simulation...");

    function pulse() { advance.publish(new ROSLIB.Message({})); }

    function clockToSec(msg) {
      var c = msg && msg.clock;
      if (!c) return null;
      return Number(c.sec || 0) + Number(c.nanosec || 0) / 1e9;
    }

    clockTopic.subscribe(function (msg) {
      var t = clockToSec(msg);
      if (t == null) return;
      simTimeSec = t;
      if (trialActive && trialStartSimSec != null) {
        trialElapsedSimSec = Math.max(0, simTimeSec - trialStartSimSec);
      }
    });

    function beginReadinessPolling() {
      if (readyPoll) return;
      var advReq = new ROSLIB.ServiceRequest({ topic: cfg.advanceTopic || "/experiment/advance" });
      readyPoll = setInterval(function () {
        if (!connected || simReady) return;
        subsClient.callService(advReq, function (res) {
          if (!((res && res.subscribers) || []).length) return;
          var pending = whitelist.length;
          var allPresent = true;
          if (pending === 0) return markReady();
          whitelist.forEach(function (t) {
            pubsClient.callService(
              new ROSLIB.ServiceRequest({ topic: t.topicName }),
              function (r) {
                if (!((r && r.publishers) || []).length) allPresent = false;
                if (--pending === 0 && allPresent) markReady();
              },
              function () { allPresent = false; pending--; }
            );
          });
        }, function () {});
      }, 500);
    }

    function markReady() {
      if (simReady) return;
      simReady = true;
      setLabel("ready", "#66bb6a");
      btn.disabled = false;
      btn.style.opacity = "1";
      btn.style.cursor = "pointer";
      if (!(window.SUBT.studyFlow && window.SUBT.studyFlow.enabled)) {
        showOverlay("Ready", "Click Start when you are ready to begin.");
      }
      clearInterval(readyPoll); readyPoll = null;
      var cbs = readyCallbacks.slice();
      readyCallbacks = [];
      cbs.forEach(function (cb) { try { cb(); } catch (e) {} });
    }

    function expectNextSim() {
      simReady = false;
      if (readyPoll) { clearInterval(readyPoll); readyPoll = null; }
      beginReadinessPolling();
    }

    // Wait until EVERY whitelisted sensor topic has published a fresh message
    // (measured after now). Only then is "trial ready" -- the previous
    // approach (fixed 1.2s wait) fired the done callback even when no data
    // had arrived, so the participant saw a spinning "waiting for data" card
    // or blank sensor view under the minigame overlay.
    //
    // Subscription is short-lived: we unsubscribe as soon as one message
    // arrives per topic. Small extra WS traffic (one message per topic per
    // trial start) is worth it -- the alternative is guessing.
    // Safety cap: if any topic doesn't publish within safetyMs, we give up
    // and call done anyway so trials can never permanently hang.
    // Fires done() the moment ANY whitelisted sensor topic publishes a
    // message. One topic is enough proof-of-life -- waiting for ALL topics
    // means the slowest one (or one that's temporarily offline, like a
    // video-mode bag between segments) blocks the whole trial start.
    // Safety cap tightened to 3s so worst case is short; a longer wait
    // means the pipeline is genuinely broken and blocking further is
    // pointless.
    function waitForFreshSensorFrames(done) {
      var wl = whitelist;
      var safetyMs = cfg.sensorReadySafetyMs || 3000;
      if (!wl.length || !connected) { setTimeout(done, 200); return; }
      var called = false;
      function fin() { if (called) return; called = true; done(); }
      var subs = [];
      var timer = setTimeout(function () {
        subs.forEach(function (s) { try { s.unsubscribe(); } catch (e) { } });
        fin();
      }, safetyMs);
      wl.forEach(function (t) {
        var sub = new ROSLIB.Topic({
          ros: ros, name: t.topicName, messageType: t.topicType,
          throttle_rate: 500,        // rate-limit; we only need ONE frame each
        });
        subs.push(sub);
        sub.subscribe(function () {
          // First-topic-wins: dismiss the moment ANY topic delivers.
          subs.forEach(function (s) { try { s.unsubscribe(); } catch (e) { } });
          clearTimeout(timer);
          fin();
        });
      });
    }
    function waitForViewerSettled(done) { waitForFreshSensorFrames(done); }

    function waitForFreshSimTick(before, done) {
      if (before == null && simTimeSec != null) {
        done();
        return;
      }
      if (before != null && simTimeSec != null && simTimeSec > before + 0.05) {
        done();
        return;
      }
      var started = Date.now();
      var timer = setInterval(function () {
        if (before == null && simTimeSec != null) {
          clearInterval(timer);
          done();
        } else if (before != null && simTimeSec != null && simTimeSec > before + 0.05) {
          clearInterval(timer);
          done();
        } else if (Date.now() - started > 5000) {
          clearInterval(timer);
          done();
        }
      }, 50);
    }

    function refreshCompassForTrial(n) {
      if (!brokerUrl || !pid || n < 1 || (total > 0 && n > total)) return Promise.resolve();
      window.SUBT.compassGoal = null;
      window.SUBT._lastTrialConfig = null;
      window.SUBT._lastTrialTimeLimitSec = 30;
      window.SUBT._lastGoalToleranceM = 0.5;
      return fetch(brokerUrl.replace(/\/$/, "") + "/trial-info?pid="
        + encodeURIComponent(pid) + "&trial=" + n)
        .then(function (r) { if (!r.ok) throw new Error("Could not load trial metadata"); return r.json(); })
        .then(function (j) {
          window.SUBT.compassGoal = j.goal || null;
          window.SUBT.compassTakeover = j.takeover || null;
          window.SUBT._lastTrialTimeLimitSec = Number(j.time_limit_sec) || 30;
          window.SUBT._lastGoalToleranceM = Number(j.goal_tolerance_m) || 0.5;
          window.SUBT._lastTrialConfig = j.config_name || null;
        });
    }

    function handoffService(action) {
      return new Promise(function (resolve, reject) {
        // This bundled ROSLIB.Service does not forward a per-call timeout.
        // Send the protocol request directly: rosbridge otherwise expires it
        // after 5 seconds, before Gazebo can finish its preparation.
        var id = "call_service:/experiment/" + action + ":" + (++ros.idCounter);
        var timeout = setTimeout(function () {
          ros.removeListener(id, response);
          reject(new Error("Trial " + action + " timed out"));
        }, 65000);
        function response(message) {
          clearTimeout(timeout);
          var result = message.values || {};
          if (message.result !== false && result.success) resolve();
          else reject(new Error(result.message || String(message.values || "Trial handoff failed")));
        }
        ros.once(id, response);
        ros.callOnConnection({ op: "call_service", id: id,
          service: "/experiment/" + action, type: "std_srvs/srv/Trigger",
          args: {}, timeout: 60.0 });
      });
    }

    function replayRequest(action, body) {
      return fetch("/segments/" + action, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {}),
      }).then(function (r) { return r.json(); }).then(function (result) {
        if (!result.ok) throw new Error(result.message || "Replay " + action + " failed");
        return result;
      });
    }

    var releasePreparedTrial = null;
    function completePage() {
      document.body.innerHTML =
        '<div style="font:16px sans-serif;color:#dedede;background:#111;'
        + 'position:fixed;inset:0;text-align:center;padding-top:120px">'
        + '<h2>Study complete</h2><p>Thank you for participating.</p>'
        + '<p>You may now close this tab.</p></div>';
    }

    function releaseToBroker(done, withdrew) {
      if (!brokerUrl || !pid) {
        if (done) done({});
        return;
      }
      var url = brokerUrl.replace(/\/$/, "") + "/release?PROLIFIC_PID="
        + encodeURIComponent(pid);
      if (withdrew) url += "&withdrew=1";
      fetch(url, { method: "POST" })
        .then(function (r) { return r.json().catch(function () { return {}; }); })
        .then(function (j) { if (done) done(j || {}); })
        .catch(function () { if (done) done({}); });
    }

    // Best-effort trial lifecycle logging. Broker enforces the collection
    // gate; on our side we always fire the POST if we have pid/broker (no
    // ordering constraint with the trial itself -- fire and forget).
    function currentMode() {
      if (window.SUBT && window.SUBT.isDraw) return "draw";
      if (window.SUBT && window.SUBT.isVideo) return "video";
      return "sim";
    }
    function currentConfigName() {
      // Populated by refreshCompassForTrial's /trial-info response
      return (window.SUBT && window.SUBT._lastTrialConfig) || null;
    }
    function postTrialLifecycle(kind, trialNum, extra) {
      if (!brokerUrl || !pid || !trialNum) return;
      var body = {
        condition: (extra && extra.condition) || null,
        mode: currentMode(),
        config: currentConfigName(),
      };
      Object.keys(extra || {}).forEach(function (k) { body[k] = extra[k]; });
      fetch(brokerUrl.replace(/\/$/, "") + "/" + kind
            + "?pid=" + encodeURIComponent(pid) + "&trial=" + trialNum, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).catch(function () {});
    }

    window.SUBT.experimentController = {
      totalTrials: function () { return total; },
      currentTrial: function () { return currentTrial; },
      trialInProgress: function () { return trialActive; },
      trialIsPractice: function () { return trialIsPractice; },
      isReady: function () { return simReady; },
      onReady: function (cb) { if (simReady) cb(); else readyCallbacks.push(cb); },
      showOverlay: showOverlay,
      hideOverlay: hideOverlay,
      expectNextSim: expectNextSim,
      prepareCondition: function (condition) {
        condition = String(condition || "D").toUpperCase();
        if (preparedCondition === condition) return;
        preparedCondition = condition;
        if (window.SUBT && typeof window.SUBT.setCondition === "function") {
          window.SUBT.setCondition(condition);
        }
        expectNextSim();
        conditionTopic.publish(new ROSLIB.Message({ data: condition }));
      },
      setChromeVisible: function (visible) {
        btn.style.display = visible ? "block" : "none";
        lbl.style.display = visible ? "block" : "none";
        trialLbl.style.display = visible ? "block" : "none";
      },
      setJoystickVisible: function (visible) {
        var joy = document.getElementById("subt-joystick");
        if (joy) joy.style.display = visible ? "block" : "none";
      },
      startTrial: function (opts, done) {
        opts = opts || {};
        opts.condition = opts.condition || (window.SUBT.isReplay ? (window.SUBT.isDraw ? 'W' : 'R') : 'D');
        if (!connected || !simReady || trialActive) return false;
        var isPractice = !!opts.isPractice;
        if (!isPractice) currentTrial += 1;
        trialActive = true;
        trialIsPractice = isPractice;
        window.SUBT.hideLidarMarkers = !!opts.hideLidarMarkers;
        trialStartSimSec = null;
        trialElapsedSimSec = 0;
        var metadata;
        if (isPractice) {
          window.SUBT.compassGoal = opts.goal || null;
          window.SUBT.compassTakeover = opts.takeover || null;
          metadata = Promise.resolve();
        } else {
          metadata = refreshCompassForTrial(currentTrial);
        }
        if (opts.condition !== "D") {
          if (typeof window.SUBT.setJoystickManual === "function") window.SUBT.setJoystickManual(false);
          this.setJoystickVisible(false);
        } else {
          this.setJoystickVisible(true);
          if (typeof window.SUBT.setJoystickManual === "function") window.SUBT.setJoystickManual(false);
        }
        var controller = this;
        var legacyLive = opts.condition === 'D' && window.SUBT_ENV
          && window.SUBT_ENV.mode !== 'browser';
        releasePreparedTrial = null;
        window.SUBT.trialPrepared = false;
        if (isPractice) trialLbl.textContent = opts.label || "Practice";
        else setTrialLabel(currentTrial);
        if (!opts.noOverlay) showOverlay("Preparing trial...");
        metadata.then(function () {
          // Terminal/standalone runners retain their two-pulse interface.
          // Browser sessions use the coordinator's prepare/release handshake.
          if (legacyLive) {
            var before = simTimeSec;
            pulse();
            return new Promise(function (resolve) {
              waitForFreshSimTick(before, function () { waitForViewerSettled(resolve); });
            });
          }
          if (opts.condition === "D") return handoffService("prepare");
          var name = currentConfigName() || (window.SUBT.getSelectedSegment && window.SUBT.getSelectedSegment());
          if (!name) throw new Error("No replay segment selected");
          var opened = window.SUBT.isDraw && typeof window.SUBT.startDrawSegment === "function"
            ? window.SUBT.startDrawSegment(name, { paused: true })
            : replayRequest("play", { name: name, paused: true });
          return Promise.resolve(opened).then(function () { return replayRequest("seek", { offset: 0 }); });
        }).then(function () {
          window.SUBT.trialPrepared = true;
          return window.SUBT.waitForCameraReady ? window.SUBT.waitForCameraReady() : Promise.resolve();
        }).then(function () {
          releasePreparedTrial = function () {
            window.SUBT.trialPrepared = false;
            return (legacyLive ? Promise.resolve()
              : opts.condition === "D" ? handoffService("resume") : replayRequest("resume"))
              .then(function () {
                if (window.SUBT.releaseCameraPreview) window.SUBT.releaseCameraPreview();
                trialStartSimSec = simTimeSec;
                trialElapsedSimSec = 0;
                if (!isPractice) postTrialLifecycle("trial-start", currentTrial, { condition: opts.condition || null });
              });
          };
          if (!opts.noOverlay) hideOverlay();
          if (opts.deferStart) { if (done) done(); }
          else return controller.resumeTrial().then(function () { if (done) done(); });
        }).catch(function (error) {
          releasePreparedTrial = null;
          showOverlay("Trial could not start", error.message);
          if (opts.onError) opts.onError(error);
        });
        return true;
      },
      resumeTrial: function () {
        if (!releasePreparedTrial) return Promise.reject(new Error("Trial is not prepared"));
        var release = releasePreparedTrial;
        releasePreparedTrial = null;
        return release();
      },
      resetPractice: function () {
        if (!trialActive || !trialIsPractice || window.SUBT.isReplay) {
          return Promise.reject(new Error("Reset is available only during driving practice"));
        }
        showOverlay("Resetting robot...", "Please wait while the robot is reset to its starting position.");
        window.SUBT.trialPrepared = true;
        if (window.SUBT.setJoystickManual) window.SUBT.setJoystickManual(false);
        return handoffService("reset_practice").then(function () {
          return window.SUBT.waitForCameraReady ? window.SUBT.waitForCameraReady() : Promise.resolve();
        }).then(function () {
          return handoffService("resume");
        }).then(function () {
          window.SUBT.trialPrepared = false;
          if (window.SUBT.releaseCameraPreview) window.SUBT.releaseCameraPreview();
          trialStartSimSec = simTimeSec;
          trialElapsedSimSec = 0;
          hideOverlay();
        }).catch(function (error) {
          showOverlay("Robot reset failed", error.message);
          throw error;
        });
      },
      holdPractice: function () {
        if (!trialActive || !trialIsPractice || window.SUBT.isReplay) {
          return Promise.reject(new Error("Only driving practice can be held"));
        }
        if (window.SUBT.setJoystickManual) window.SUBT.setJoystickManual(false);
        this.setJoystickVisible(false);
        return handoffService("hold_practice");
      },
      repeatPractice: function () {
        // Backend remains held on this same practice entry. The next prepare
        // request respawns it; do not send the normal advance pulse here.
        if (!trialActive || !trialIsPractice) throw new Error("No practice to repeat");
        trialActive = false;
        trialIsPractice = false;
        releasePreparedTrial = null;
      },
      stopTrial: function (done) {
        if (!trialActive) { if (done) done(); return false; }
        releasePreparedTrial = null;
        window.SUBT.trialPrepared = false;
        var stopped;
        if (window.SUBT.isReplay) stopped = replayRequest("stop");
        else if (!window.SUBT_ENV || window.SUBT_ENV.mode === 'browser') stopped = handoffService("stop");
        else { pulse(); stopped = Promise.resolve(); }
        var wasPractice = trialIsPractice;
        trialActive = false;
        trialIsPractice = false;
        if (simTimeSec != null && trialStartSimSec != null) {
          trialElapsedSimSec = Math.max(0, simTimeSec - trialStartSimSec);
        }
        if (!wasPractice) {
          postTrialLifecycle("trial-end", currentTrial, {
            elapsed_sim_sec: trialElapsedSimSec,
          });
        }
        stopped.then(function () {
          // Do not prepare the next practice until the runner acknowledges
          // stopping this one. Topic pulses and service requests can reorder.
          if (wasPractice) expectNextSim();
          if (done) done();
        }).catch(function (error) { showOverlay("Trial could not stop", error.message); });
        return true;
      },
      simTimeSec: function () { return simTimeSec; },
      trialElapsedSimSec: function () { return trialElapsedSimSec; },
      trialTimeLimitSec: function () {
        return (window.SUBT && window.SUBT._lastTrialTimeLimitSec) || 30;
      },
      goalToleranceM: function () {
        return (window.SUBT && window.SUBT._lastGoalToleranceM) || 0.5;
      },
      finishAndRelease: function () {
        releaseToBroker(function (j) {
          if (j && j.completion_url && !/REPLACE_ME/.test(j.completion_url))
            location.href = j.completion_url;
          else completePage();
        }, false);
      },
      exitStudy: function () {
        releaseToBroker(function (j) {
          if (j && j.withdrawal_url && !/REPLACE_ME/.test(j.withdrawal_url))
            location.href = j.withdrawal_url;
          else {
            document.body.innerHTML =
              '<div style="font:16px sans-serif;color:#dedede;background:#111;'
              + 'position:fixed;inset:0;text-align:center;padding-top:120px">'
              + '<h2>You have exited the study</h2>'
              + '<p>If you are using Prolific, please return the assignment.</p>'
              + '<p>You may now close this tab.</p></div>';
          }
        }, true);
      }
    };

    ros.on("connection", function () {
      connected = true;
      setLabel("connected, waiting for sim...", "#ffa726");
      beginReadinessPolling();
    });
    ros.on("error", function () { setLabel("error", "#ef5350"); });
    ros.on("close", function () {
      connected = false; simReady = false;
      if (readyPoll) { clearInterval(readyPoll); readyPoll = null; }
      btn.disabled = true;
      btn.style.opacity = "0.5";
      btn.style.cursor = "not-allowed";
      setLabel("reconnecting...", "#ffa726");
      showOverlay("Reconnecting to simulation...");
      setTimeout(function () { ros.connect(rosbridgeUrl()); }, 2000);
    });

    // Legacy local/debug button mode. The richer study flow hides this button
    // and drives the same controller methods itself.
    if (!(window.SUBT.studyFlow && window.SUBT.studyFlow.enabled)) {
      var debounceUntil = 0;
      btn.addEventListener("click", function () {
        if (window.SUBT && window.SUBT.duplicateTab) return;
        var now = +new Date();
        if (now < debounceUntil) return;
        debounceUntil = now + (cfg.debounceMs || 800);
        if (!trialActive) {
          window.SUBT.experimentController.startTrial({}, function () {});
          btn.textContent = (total > 0 && currentTrial >= total) ? (cfg.finishLabel || "Finish") : (cfg.label || "Next trial");
        } else if (total > 0 && currentTrial >= total) {
          window.SUBT.experimentController.stopTrial(function () {
            window.SUBT.experimentController.finishAndRelease();
          });
        } else {
          window.SUBT.experimentController.stopTrial(function () {
            if (cfg.minigameBetweenTrials && window.SUBT && typeof window.SUBT.showMinigame === "function") {
              window.SUBT.showMinigame(function () {
                window.SUBT.experimentController.startTrial({}, function () {});
              });
            } else {
              window.SUBT.experimentController.startTrial({}, function () {});
            }
          });
        }
      });
      document.body.appendChild(btn);
      document.body.appendChild(lbl);
    } else {
      document.body.appendChild(btn);
      document.body.appendChild(lbl);
      window.SUBT.experimentController.setChromeVisible(false);
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
