use super::*;
use gloo_timers::callback::Interval;
use leptos::prelude::*;
use std::sync::Arc;
use wasm_bindgen::prelude::*;

impl Pane {
    fn title(self) -> &'static str {
        match self {
            Self::Terminal1 => "Node terminal",
            Self::Circuit => "Circuit",
            Self::Simulation => "Simulation",
            Self::Terminal2 => "Edge terminal",
            Self::EdgeDevice => "Edge device",
            Self::Dashboard => "Dashboard",
            Self::CodeEditor => "Code editor",
            Self::Server => "Server",
        }
    }

    fn plane(self) -> &'static str {
        match self {
            Self::Terminal2 | Self::EdgeDevice => "EDGE",
            Self::Dashboard | Self::Server => "CLOUD",
            _ => "NODE",
        }
    }
}

fn dispatch(demo: &Demo, state: RwSignal<State>, source: Pane, command: Command) {
    state.update(|state| {
        for event in demo.events(state, source, command) {
            state.apply(&event);
        }
    });
}

#[wasm_bindgen]
pub fn start(scenario: &str) -> Result<(), JsValue> {
    let demo = Arc::new(Demo::parse(scenario).map_err(|error| JsValue::from_str(&error))?);
    mount_to_body(move || showcase(demo));
    Ok(())
}

fn showcase(demo: Arc<Demo>) -> impl IntoView {
    let state = RwSignal::new(State::default());
    let layout = RwSignal::new(Pane::DEFAULT.to_vec());
    let playback = demo.clone();
    let playing = Memo::new(move |_| state.with(|s| s.node_clock.playing || s.edge_clock.playing));
    Effect::new(move |_: Option<Option<Interval>>| {
        playing.get().then(|| {
            let demo = playback.clone();
            Interval::new(TICK_MS, move || {
                for pane in TERMINALS {
                    if state.with_untracked(|s| s.clock(pane).playing) {
                        dispatch(&demo, state, pane, Command::Step);
                    }
                }
            })
        })
    });
    let end = demo.end(Pane::Terminal1) + demo.end(Pane::Terminal2);
    let engine = demo.engine.clone();
    view! {
        <a class="skip" href="#main">"Skip to content"</a>
        <header class="frame site-header">
            <a class="brand" href="../">
                <img class="brand-mark" src="../logo_basic.png" width="36" height="36" alt=""/>
                <span class="brand-name">"Centameta"</span>
            </a>
            <nav class="modes" aria-label="Ways to explore">
                <a href="../#human">"Human"</a>
                <a href="../agent/">"Agent"</a>
                <a href="../dev/">"Dev"</a>
                <a href="./" aria-current="page">"Live Preview"</a>
                <a href="../demo/">"Demo"</a>
                <a href="../product/">"Product"</a>
            </nav>
            <nav class="site-links" aria-label="Centameta resources">
                <a href="https://app.labwired.com/playground" target="_blank" rel="noopener noreferrer">
                    "LabWired Playground"<span class="visually-hidden">" (another company's site, opens in a new tab)"</span>
                </a>
                <a href="../blogs/">"Blog"</a>
                <a href="#contact">"Contact"</a>
            </nav>
        </header>
        <main class="frame preview" id="main">
            <div class="preview-hero">
                <div>
                    <p class="eyebrow">"SYSTEM 01 / NODE → EDGE → CLOUD"</p>
                    <h1>"Live Preview"</h1>
                    <p class="subtitle">"A recording you can step through. The firmware ran in LabWired, an open source simulator made by another developer. The edge and cloud data is simulated."</p>
                </div>
                <div class="provenance"><strong>"Recorded replay"</strong><span>{engine}</span></div>
            </div>
            <div class="toolbar" aria-label="Playback and window controls">
                {[(Command::Play,"Play"), (Command::Pause,"Pause"), (Command::Step,"Step"), (Command::Reset,"Reset")]
                    .into_iter().map({
                    let demo = demo.clone();
                    move |(command, label)| {
                        let demo = demo.clone();
                        view! {
                            <button type="button" class:primary=move || command == Command::Play
                                disabled=move || state.with(|s| {
                                    let cursor = s.node_clock.cursor + s.edge_clock.cursor;
                                    let playing = s.node_clock.playing || s.edge_clock.playing;
                                    match command {
                                        Command::Play => cursor == end || (s.node_clock.playing && s.edge_clock.playing),
                                        Command::Pause => !playing,
                                        Command::Step => cursor == end,
                                        Command::Reset => cursor == 0 && !playing,
                                    }
                                })
                                on:click=move |_| {
                                    for pane in TERMINALS { dispatch(&demo, state, pane, command); }
                                }>{label}</button>
                        }
                    }
                }).collect_view()}
                <output aria-live="polite" class="progress">{move || state.with(|s| {
                    let cursor = s.node_clock.cursor + s.edge_clock.cursor;
                    let status = if cursor == end { "COMPLETE" } else if s.node_clock.playing || s.edge_clock.playing { "PLAYING" } else { "READY" };
                    format!("{status} / {cursor:02} OF {end:02}")
                })}</output>
                <details class="windows">
                    <summary>"Windows"</summary>
                    <div class="window-list">
                        {Pane::DEFAULT.into_iter().map(move |pane| view! {
                            <label>
                                <input type="checkbox" prop:checked=move || layout.with(|list| list.contains(&pane))
                                    on:change=move |ev| layout.update(|list| {
                                        if event_target_checked(&ev) {
                                            if !list.contains(&pane) { list.push(pane); }
                                        } else {
                                            list.retain(|item| *item != pane);
                                        }
                                    })/>
                                {pane.title()}
                            </label>
                        }).collect_view()}
                    </div>
                </details>
            </div>
            <div class="grid" aria-label="Showcase windows">
                <For each=move || layout.get() key=|pane| *pane children=move |pane| {
                    window(pane, layout, state, demo.clone())
                }/>
            </div>
            <Show when=move || layout.with(Vec::is_empty)>
                <p class="empty">"No windows open. Use Windows to restore a pane."</p>
            </Show>
            <p class="replay-note">"LOCAL REPLAY / NO LIVE DEVICES OR SERVICES"</p>
        </main>
        <footer class="frame site-footer">
            <div class="footer-columns">
                <section id="contact" aria-labelledby="contact-title">
                    <h2 id="contact-title">"Contact"</h2>
                    <ul class="channel-list">
                        <li><a href="mailto:info@centameta.com">"info@centameta.com"</a></li>
                        <li><a href="tel:+14154759666">"+1 415 475 9666"</a></li>
                        <li>"San Francisco, California"</li>
                    </ul>
                </section>
                <section aria-labelledby="channels-title">
                    <h2 id="channels-title">"Channels"</h2>
                    <ul class="channel-list">
                        <li><a href="https://github.com/centameta">"GitHub"</a></li>
                        <li><a href="https://www.linkedin.com/company/centameta">"LinkedIn"</a></li>
                        <li><a href="../blogs/">"Engineering blog"</a></li>
                    </ul>
                </section>
            </div>
            <p>"Centameta · Embedded systems, firmware, edge telemetry, and analytics"</p>
        </footer>
    }
}

fn shift(layout: RwSignal<Vec<Pane>>, pane: Pane, offset: isize) {
    layout.update(|list| {
        if let Some(index) = list.iter().position(|item| *item == pane)
            && let Some(next) = index
                .checked_add_signed(offset)
                .filter(|next| *next < list.len())
        {
            list.swap(index, next);
        }
    });
}

fn window(
    pane: Pane,
    layout: RwSignal<Vec<Pane>>,
    state: RwSignal<State>,
    demo: Arc<Demo>,
) -> impl IntoView {
    view! {
        <section class="pane" data-plane=pane.plane() aria-label=pane.title()>
            <header class="pane-head">
                <div><p>{pane.plane()}</p><h2>{pane.title()}</h2></div>
                <div class="moves">
                    <button type="button" aria-label=format!("Move {} earlier", pane.title())
                        disabled=move || layout.with(|list| list.first() == Some(&pane))
                        on:click=move |_| shift(layout, pane, -1)>"←"</button>
                    <button type="button" aria-label=format!("Move {} later", pane.title())
                        disabled=move || layout.with(|list| list.last() == Some(&pane))
                        on:click=move |_| shift(layout, pane, 1)>"→"</button>
                    <button type="button" aria-label=format!("Close {}", pane.title())
                        on:click=move |_| layout.update(|list| list.retain(|item| *item != pane))>"×"</button>
                </div>
            </header>
            <div class="pane-body">{content(pane, state, demo)}</div>
        </section>
    }
}

fn content(pane: Pane, state: RwSignal<State>, demo: Arc<Demo>) -> AnyView {
    match pane {
        Pane::Terminal1 | Pane::Terminal2 => terminal(pane, state, demo).into_any(),
        Pane::Circuit => {
            let manifest = demo.manifest.clone();
            view! {
                <Show when=move || state.with(|s| !s.components.is_empty())
                    fallback=|| view! { <p class="empty">"Awaiting board manifest."</p> }>
                    <p class="caption">{move || state.with(|s| s.components.join(" · "))}</p>
                    {move || state.with(|s| s.connections.clone()).into_iter().map(|connection| {
                        let label = format!("{} → {}: {}", connection.from, connection.to, connection.signal);
                        view! {
                            <svg class="diagram" viewBox="0 0 280 66" role="img" aria-label=label>
                                <rect x="8" y="39" width="12" height="12" rx="2"/>
                                <path d="M20 45H260"/>
                                <circle cx="267" cy="45" r="6"/>
                                <text x="8" y="22">{connection.from}</text>
                                <text x="273" y="22" text-anchor="end">{connection.to}</text>
                                <text x="140" y="39" text-anchor="middle">{connection.signal}</text>
                            </svg>
                        }
                    }).collect_view()}
                    <p class="caption">{manifest.clone()}</p>
                </Show>
            }.into_any()
        }
        Pane::Simulation => simulation(state, demo).into_any(),
        Pane::EdgeDevice => view! {
            <ol class="pipeline">
                <li class:ready=move || state.with(|s| s.edge >= 1)>"Node serial"</li>
                <li class:ready=move || state.with(|s| s.edge >= 1)>"Nix edge gateway"</li>
                <li class:ready=move || state.with(|s| s.edge >= 2)>"MQTT broker"</li>
            </ol>
            <p class="caption">{move || state.with(|s| format!("{} simulated MQTT frames", s.telemetry.len()))}</p>
        }.into_any(),
        Pane::Dashboard => view! {
            <p class="caption">"SIMULATED / TEMPERATURE"</p>
            <p class="metric">{move || state.with(|s| s.telemetry.last().map_or_else(
                || "—".to_owned(), |r| format!("{:.2} °C", f64::from(r.temperature_centi_c) / 100.0)
            ))}</p>
            <p class="caption">{move || state.with(|s| format!("{} readings / fleet-server schema", s.telemetry.len()))}</p>
        }.into_any(),
        Pane::CodeEditor | Pane::Server => ().into_any(),
    }
}

fn terminal(pane: Pane, state: RwSignal<State>, demo: Arc<Demo>) -> impl IntoView {
    let input = RwSignal::new(String::new());
    let error = RwSignal::new(None::<String>);
    let transcript = demo.clone();
    view! {
        <pre class="console">{move || state.with(|s| {
            if pane == Pane::Terminal1 {
                if s.node_clock.cursor == 0 { return "node: ready to load fixture".to_owned(); }
                format!("> load {}\n> replay UART\n{}",
                    transcript.fixture,
                    if s.passed { "PASS / expected output reached" }
                    else if s.node_clock.cursor == transcript.end(Pane::Terminal1) { "FAIL / expected output not reached" }
                    else { "Awaiting run completion" })
            } else {
                match s.edge {
                    0 => "edge: ready to configure".into(),
                    1 => format!("> nix edge profile\nserial = {}", transcript.edge_config.serial_source),
                    _ => format!("> nix edge profile\nserial = {}\n> mqtt configure\nbroker = {}\ntopic = {}\n{} frames published (simulated)",
                        transcript.edge_config.serial_source, transcript.edge_config.broker,
                        transcript.edge_config.topic, s.telemetry.len()),
                }
            }
        })}</pre>
        <form on:submit=move |event| {
            event.prevent_default();
            if let Some(command) = Command::parse(&input.get_untracked()) {
                dispatch(&demo, state, pane, command);
                input.set(String::new());
                error.set(None);
            } else {
                error.set(Some("Unknown command. Use play, pause, step, or reset.".into()));
            }
        }>
            <label class="sr-only" for=format!("command-{}", pane.plane())>{format!("{} command", pane.title())}</label>
            <input id=format!("command-{}", pane.plane()) type="text" autocomplete="off"
                placeholder="play · pause · step · reset" prop:value=input
                on:input=move |event| input.set(event_target_value(&event))/>
            <button type="submit">"Run"</button>
        </form>
        <p class="error" role="status">{error}</p>
    }
}

fn simulation(state: RwSignal<State>, demo: Arc<Demo>) -> impl IntoView {
    let samples = demo.analog.samples.clone();
    let fixture = demo.analog.fixture.clone();
    let channel = demo.analog.channel.clone();
    let caption = format!("{fixture} · {channel} · 0–40 ms");
    let gaps = demo
        .gaps
        .iter()
        .map(|gap| gap.detail.as_str())
        .collect::<Vec<_>>()
        .join("; ");
    let uart = demo.clone();
    let cycles = demo.clone();
    view! {
        <p class="badge" title=gaps>{demo.fidelity.clone()}</p>
        <svg class="waveform" viewBox="0 0 280 66" role="img" aria-label=caption.clone()>
            <path d="M0 56H280M0 32H280M0 8H280" class="gridlines"/>
            <polyline points=move || state.with(|s| {
                let count = samples.len() * s.uart_chunks / demo.uart.len().max(1);
                samples.iter().take(count).map(|[ms, volts]| format!("{:.2},{:.2}", ms * 7.0, 60.0 - volts * 15.0))
                    .collect::<Vec<_>>().join(" ")
            })/>
        </svg>
        <p class="caption">{caption}</p>
        <p class="caption">{move || state.with(|s| {
            s.uart_chunks.checked_sub(1).map_or_else(|| "UART / awaiting output".into(), |index| {
                format!("ESP32-C3 UART / {} captured cycles", cycles.uart[index].cycles)
            })
        })}</p>
        <pre class="console uart" tabindex="0">{move || state.with(|s| {
            uart.uart.iter().take(s.uart_chunks).map(|batch| batch.text.as_str()).collect::<String>()
        })}</pre>
    }
}
