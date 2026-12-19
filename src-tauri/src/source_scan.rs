//! Bounded filesystem scanning for alarm and folder commands.
//!
//! Windows cannot cancel a directory enumeration stalled in a filesystem
//! driver or on a disconnected share. A preferred-folder worker and a separate
//! backup-folder worker each have one queued job. A stalled preferred share
//! cannot consume the backup worker; callers have their own five-second limit.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc};
use std::time::Instant;

use tokio::sync::oneshot;

use crate::library::{self, RecentTracks};

pub struct Pick {
    pub path: PathBuf,
    pub total: usize,
    pub completed_at: Instant,
}

type ScanResult = Result<Vec<PathBuf>, String>;
type AuthorizeTrack = Box<dyn FnOnce(&Path) -> Result<(), String> + Send>;

enum Job {
    Scan {
        path: PathBuf,
        reply: oneshot::Sender<ScanResult>,
    },
    Pick {
        path: PathBuf,
        held: Option<PathBuf>,
        recent: Arc<RecentTracks>,
        authorize: AuthorizeTrack,
        reply: oneshot::Sender<Result<Option<Pick>, String>>,
    },
}

impl Job {
    fn abandoned(&self) -> bool {
        match self {
            Job::Scan { reply, .. } => reply.is_closed(),
            Job::Pick { reply, .. } => reply.is_closed(),
        }
    }
}

pub struct Scanner {
    preferred: mpsc::SyncSender<Job>,
    backup: mpsc::SyncSender<Job>,
}

fn queue_error(error: &mpsc::TrySendError<Job>) -> String {
    match error {
        mpsc::TrySendError::Full(_) => "folder scanner is busy".into(),
        mpsc::TrySendError::Disconnected(_) => "folder scanner stopped".into(),
    }
}

impl Scanner {
    pub fn new() -> Self {
        Self::with_scan(library::scan)
    }

    /// The injected scanner lets the non-disruptive probe hold one lane open
    /// without depending on a real network filesystem or touching app data.
    pub fn with_scan(
        scan: impl Fn(&Path) -> io::Result<Vec<PathBuf>> + Send + Sync + 'static,
    ) -> Self {
        fn worker(
            name: &str,
            scan: Arc<impl Fn(&Path) -> io::Result<Vec<PathBuf>> + Send + Sync + 'static>,
        ) -> mpsc::SyncSender<Job> {
            let (jobs, receiver) = mpsc::sync_channel::<Job>(1);
            std::thread::Builder::new()
                .name(format!("aerowave-folder-{name}"))
                .spawn(move || {
                    let scan_folder = |path: &Path| {
                        scan(path).map_err(|error| format!("Could not scan folder: {error}"))
                    };
                    while let Ok(job) = receiver.recv() {
                        // Skip queued work after the consumer has gone away.
                        if job.abandoned() {
                            continue;
                        }
                        match job {
                            Job::Scan { path, reply } => {
                                let _ = reply.send(scan_folder(&path));
                            }
                            Job::Pick {
                                path,
                                held,
                                recent,
                                authorize,
                                reply,
                            } => {
                                let files = scan_folder(&path);
                                // Cancellation can arrive during the scan. Skip
                                // canonicalization for an obsolete request.
                                if reply.is_closed() {
                                    continue;
                                }
                                let result = files.and_then(|files| {
                                    let track = held
                                        .filter(|track| files.contains(track))
                                        .or_else(|| library::choose_random(&files, &recent));
                                    track
                                        .map(|track| {
                                            authorize(&track)?;
                                            Ok(Pick {
                                                path: track,
                                                total: files.len(),
                                                completed_at: Instant::now(),
                                            })
                                        })
                                        .transpose()
                                });
                                let _ = reply.send(result);
                            }
                        }
                    }
                })
                .expect("start folder scanner");
            jobs
        }
        let scan = Arc::new(scan);
        Self {
            preferred: worker("preferred", scan.clone()),
            backup: worker("backup", scan),
        }
    }

    pub fn scan(&self, path: PathBuf) -> Result<oneshot::Receiver<ScanResult>, String> {
        let (reply, receiver) = oneshot::channel();
        self.preferred
            .try_send(Job::Scan { path, reply })
            .map_err(|error| queue_error(&error))?;
        Ok(receiver)
    }

    pub fn pick(
        &self,
        path: PathBuf,
        held: Option<PathBuf>,
        recent: Arc<RecentTracks>,
        backup: bool,
        authorize: impl FnOnce(&Path) -> Result<(), String> + Send + 'static,
    ) -> Result<oneshot::Receiver<Result<Option<Pick>, String>>, String> {
        let (reply, receiver) = oneshot::channel();
        let jobs = if backup {
            &self.backup
        } else {
            &self.preferred
        };
        jobs.try_send(Job::Pick {
            path,
            held,
            recent,
            authorize: Box::new(authorize),
            reply,
        })
        .map_err(|error| queue_error(&error))?;
        Ok(receiver)
    }
}
