//! Non-disruptive probe for the production folder worker lanes. No app,
//! settings, filesystem share, alarm, or power transition is involved.
#![allow(dead_code)]

#[path = "../src/library.rs"]
mod library;
#[path = "../src/source_scan.rs"]
mod source_scan;

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use aerowave_core::source_resolution::{Decision, Resolution};

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    check_scan_errors().await;
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let started = Arc::new(AtomicUsize::new(0));
    let preferred_calls = Arc::new(AtomicUsize::new(0));
    let preferred_authorizations = Arc::new(AtomicUsize::new(0));
    let scanner =
        scanner_with_stalled_preferred(gate.clone(), started.clone(), preferred_calls.clone());
    let recent = Arc::new(library::RecentTracks::default());
    let first = scanner
        .pick("stalled-preferred".into(), None, recent.clone(), false, {
            let count = preferred_authorizations.clone();
            move |_| {
                count.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }
        })
        .unwrap();
    let start = Instant::now();
    while started.load(Ordering::SeqCst) == 0 && start.elapsed() < Duration::from_secs(1) {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(started.load(Ordering::SeqCst), 1);

    check_backup_fallback(&scanner, &recent).await;

    // A second occurrence for the same hung folder can occupy only its one
    // queue slot. Expiring it must keep the backup lane free, and its closed
    // receiver must make the worker skip the old scan when it finally wakes.
    let second = scanner
        .pick("stalled-preferred".into(), None, recent.clone(), false, {
            let count = preferred_authorizations.clone();
            move |_| {
                count.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }
        })
        .unwrap();
    drop(first);
    drop(second);
    let next_backup = scanner
        .pick(
            "responsive-backup".into(),
            None,
            recent.clone(),
            true,
            |_| Ok(()),
        )
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(500), next_backup)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .is_some()
    );

    {
        let (lock, cv) = &*gate;
        *lock.lock().unwrap() = true;
        cv.notify_one();
    }
    let retry_deadline = Instant::now() + Duration::from_secs(1);
    let third = loop {
        let count = preferred_authorizations.clone();
        match scanner.pick(
            "stalled-preferred".into(),
            None,
            recent.clone(),
            false,
            move |_| {
                count.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        ) {
            Ok(receiver) => break receiver,
            Err(_) if Instant::now() < retry_deadline => {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            Err(error) => panic!("preferred lane did not recover: {error}"),
        }
    };
    let third = tokio::time::timeout(Duration::from_secs(1), third)
        .await
        .unwrap()
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(third.path, PathBuf::from("preferred.mp3"));
    assert_eq!(
        preferred_calls.load(Ordering::SeqCst),
        2,
        "expired queued scan must not run"
    );
    assert_eq!(
        preferred_authorizations.load(Ordering::SeqCst),
        1,
        "expired scan must not authorize"
    );
    println!("folder scan lanes, fallback deadline, stale queue skipping and capacity: ok");
}

async fn check_backup_fallback(
    scanner: &source_scan::Scanner,
    recent: &Arc<library::RecentTracks>,
) {
    let backup = scanner
        .pick(
            "responsive-backup".into(),
            None,
            Arc::clone(recent),
            true,
            |_| Ok(()),
        )
        .unwrap();
    let backup = tokio::time::timeout(Duration::from_millis(500), backup)
        .await
        .unwrap()
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(backup.path, PathBuf::from("backup.mp3"));
    let mut resolution = Resolution::new(0);
    resolution.backup(Some(backup.path), 100);
    assert_eq!(
        resolution.decide(2_000),
        Some(Decision::Backup(PathBuf::from("backup.mp3")))
    );
}

fn scanner_with_stalled_preferred(
    gate: Arc<(Mutex<bool>, Condvar)>,
    started: Arc<AtomicUsize>,
    preferred_calls: Arc<AtomicUsize>,
) -> source_scan::Scanner {
    source_scan::Scanner::with_scan(move |path: &Path| {
        if path == Path::new("stalled-preferred") {
            let n = preferred_calls.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                started.store(1, Ordering::SeqCst);
                let (lock, cv) = &*gate;
                let mut released = lock.lock().unwrap();
                while !*released {
                    released = cv.wait(released).unwrap();
                }
            }
            Ok(vec![PathBuf::from("preferred.mp3")])
        } else {
            Ok(vec![PathBuf::from("backup.mp3")])
        }
    })
}

async fn check_scan_errors() {
    let root = std::env::temp_dir().join(format!("aerowave-scan-{:016x}", rand::random::<u64>()));
    fs::create_dir(&root).unwrap();
    let missing = root.join("missing");
    let scanner = source_scan::Scanner::new();
    let entries = scanner.scan(root.clone()).unwrap().await.unwrap().unwrap();
    assert_eq!(entries, Vec::<PathBuf>::new());
    assert_eq!(
        library::scan(&missing).unwrap_err().kind(),
        ErrorKind::NotFound
    );
    assert!(scanner
        .scan(missing.clone())
        .unwrap()
        .await
        .unwrap()
        .is_err());

    let backup_track = root.join("backup.mp3");
    fs::File::create(&backup_track).unwrap();
    #[cfg(unix)]
    check_partial_scan(&root, &backup_track);
    assert_eq!(
        library::scan(&backup_track).unwrap_err().kind(),
        ErrorKind::NotADirectory
    );
    let recent = Arc::new(library::RecentTracks::default());
    let preferred = scanner
        .pick(missing, None, recent.clone(), false, |_| Ok(()))
        .unwrap()
        .await
        .unwrap();
    assert!(matches!(&preferred, Err(error) if error.contains("missing")));
    let backup = scanner
        .pick(root.clone(), None, recent, true, |_| Ok(()))
        .unwrap()
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let mut resolution = Resolution::new(0);
    resolution.preferred(preferred.ok().flatten().map(|pick| pick.path), 100);
    resolution.backup(Some(backup.path), 100);
    assert_eq!(
        resolution.decide(100),
        Some(Decision::Backup(backup_track.clone()))
    );
    fs::remove_file(backup_track).unwrap();
    fs::remove_dir(root).unwrap();
}

#[cfg(unix)]
fn check_partial_scan(root: &Path, expected_track: &Path) {
    use std::os::unix::fs::PermissionsExt;

    let child = root.join("unreadable");
    fs::create_dir(&child).unwrap();
    let original = fs::metadata(&child).unwrap().permissions();
    fs::set_permissions(&child, fs::Permissions::from_mode(0o000)).unwrap();
    let root_scan = library::scan(root);
    let child_scan = library::scan(&child);
    fs::set_permissions(&child, original).unwrap();
    fs::remove_dir(child).unwrap();

    assert_eq!(root_scan.unwrap(), [expected_track.to_path_buf()]);
    // A privileged runner can enumerate the child despite its mode.
    if let Err(error) = child_scan {
        assert_eq!(error.kind(), ErrorKind::PermissionDenied);
    }
}

#[tokio::test]
async fn missing_folder_errors_are_distinct_from_empty_folders_and_allow_fallback() {
    tokio::time::timeout(Duration::from_secs(5), check_scan_errors())
        .await
        .expect("the folder workers should complete local scans");
}
