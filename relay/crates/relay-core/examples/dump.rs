//! Prints the state Relay would draw, after running the core for N seconds (default 20).
//! `bash scripts/cargo.sh run -p relay-core --example dump -- 40 [--no-probes]`
use relay_core::engine::{Engine, Paths};
use relay_core::probe::SystemProbe;
use std::time::{Duration, Instant};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let secs: u64 = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(20);
    let probes = !args.iter().any(|a| a == "--no-probes");
    let mut engine = Engine::new(Paths::system().expect("no home folder"), probes);
    let mut last = None;
    let begin = Instant::now();
    let end = begin + Duration::from_secs(secs);
    let mut rounds = 0;
    while Instant::now() < end {
        if let Some(s) = engine.tick(relay_core::time::now_ms(), &SystemProbe) {
            last = Some(s);
        }
        rounds += 1;
        if rounds <= 2 {
            eprintln!("round {rounds} done after {} ms", begin.elapsed().as_millis());
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    println!("{}", serde_json::to_string_pretty(&last).unwrap_or_default());
}
