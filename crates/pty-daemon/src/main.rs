mod assets;
mod commands;
mod complete;
mod daemon_info;
mod integration;
mod kitty_graphics;
mod launcher_env;
mod link_preview;
mod plugins;
mod precmd_git;
mod redact;
mod session;
mod shell_env;
mod specs;
mod store;
mod unix;
mod ws;

use anyhow::Result;
use std::sync::Arc;
use tracing::info;
use tracing_subscriber::EnvFilter;

/// pty-daemon — owns the shells; the UI connects over a token-protected WebSocket.
///
///   pty-daemon                     run in the foreground (dev.sh)
///   pty-daemon --detach            start in the background and return once it's up;
///                                  sessions outlive the app (production default)
///   pty-daemon --exit-with-parent  quit when stdin closes (the app holds it open), so
///                                  sessions end with the app (DAIMON_PERSIST=0)
///   pty-daemon --info              print {port, token, selfBuild, running} as JSON
///   pty-daemon --token             print the token
///
/// Port: DAIMON_PORT (default 7878).
fn main() -> Result<()> {
    // Before anything else (and before any thread): drop the launcher's CEF preloads.
    launcher_env::scrub();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let has = |flag: &str| args.iter().any(|a| a == flag);
    if has("--info") {
        return daemon_info::print_info();
    }
    if has("--token") {
        println!("{}", daemon_info::token()?);
        return Ok(());
    }
    if has("--detach") {
        #[cfg(unix)]
        return daemon_info::detach(&args);
    }

    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env().add_directive("pty_daemon=debug".parse()?))
        .init();

    // PATH for the commands the daemon runs (see shell_env.rs).
    shell_env::init();

    let exit_with_parent = has("--exit-with-parent");

    tokio::runtime::Runtime::new()?.block_on(async {
        let port = daemon_info::port();
        let listener = match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            Ok(l) => l,
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
                eprintln!("port {port} is in use — is another pty-daemon running? (pty-daemon --info)");
                std::process::exit(3);
            }
            Err(e) => return Err(e.into()),
        };

        // UNIX domain socket for privileged commands (uid ownership = auth, no token).
        let sock_path = daemon_info::socket_path();
        let _ = std::fs::remove_file(&sock_path); // remove stale socket
        std::fs::create_dir_all(sock_path.parent().unwrap())?;
        let unix_listener = tokio::net::UnixListener::bind(&sock_path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&sock_path, std::fs::Permissions::from_mode(0o600))?;
        }
        let token = daemon_info::token()?;
        daemon_info::publish(port, &token)?;
        let db = Arc::new(store::Store::open()?);
        info!("daimon pty-daemon listening on 127.0.0.1:{port}, socket {}", sock_path.display());

        // Share SessionManager between TCP (output broadcast) and UNIX (command handling).
        let (event_tx, event_rx) = tokio::sync::mpsc::channel::<session::SessionEvent>(1024);
        let mgr = Arc::new(tokio::sync::Mutex::new(session::SessionManager::new(event_tx.clone())));

        // Shutdown: SIGKILL every session's process group so no command outlives the daemon,
        // then exit. Covers both the signal path and the --exit-with-parent stdin-close path.
        let shutdown = {
            let mgr = mgr.clone();
            move || {
                let mgr = mgr.clone();
                async move {
                    mgr.lock().await.kill_all();
                    daemon_info::unpublish(port);
                    std::process::exit(0);
                }
            }
        };

        {
            let shutdown = shutdown.clone();
            tokio::spawn(async move {
                let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).unwrap();
                tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = term.recv() => {} }
                shutdown().await;
            });
        }
        if exit_with_parent {
            let shutdown = shutdown.clone();
            tokio::spawn(async move {
                // The app holds our stdin open; EOF means it exited.
                let mut stdin = tokio::io::stdin();
                let mut buf = [0u8; 256];
                use tokio::io::AsyncReadExt;
                while let Ok(n) = stdin.read(&mut buf).await { if n == 0 { break; } }
                info!("parent app exited — shutting down");
                shutdown().await;
            });
        }

        let db2 = db.clone();
        let mgr2 = mgr.clone();
        tokio::spawn(async move {
            if let Err(e) = unix::serve(unix_listener, mgr2, db2, port).await {
                tracing::error!("[unix] serve error: {e}");
            }
        });
        ws::serve(listener, db, event_tx, event_rx).await
    })
}
