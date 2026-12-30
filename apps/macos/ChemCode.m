#import "ChemCode.h"
#import "WorkerPaths.h"
#include <unistd.h>

NSString *const WorkspaceLocationKey = @"WorkspaceLocation";
static NSString *const MainWindowAutosaveName = @"ChemCodeMainWindow";
// First launch can include system verification and Rosetta translation.
static const NSTimeInterval DesktopStartupTimeout = 60;

@implementation ChemCode

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    self.popups = [NSMutableArray array];
    self.downloads = [NSMapTable strongToStrongObjectsMapTable];
    self.readiness = [NSURLSession sessionWithConfiguration:NSURLSessionConfiguration.ephemeralSessionConfiguration];
    self.token = [NSUUID.UUID.UUIDString stringByAppendingString:NSUUID.UUID.UUIDString];
    NSDictionary *environment = NSProcessInfo.processInfo.environment;
    self.monitorWake = [environment[@"CHEM_CODE_MONITOR_WAKE"] isEqual:@"1"];
    NSInteger port = environment[@"CHEM_CODE_DESKTOP_PORT"]
        ? [environment[@"CHEM_CODE_DESKTOP_PORT"] integerValue] : 17895;
    if (port < 1024 || port > 65535) {
        [self startupError:@"本地端口无效。"];
        return;
    }
    self.origin = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%ld", port]];
    NSFileManager *files = NSFileManager.defaultManager;
    NSString *path = environment[@"CHEM_CODE_DESKTOP_DATA"]
        ?: [NSUserDefaults.standardUserDefaults stringForKey:WorkspaceLocationKey];
    self.dataDirectory = path.length ? [NSURL fileURLWithPath:path isDirectory:YES]
        : [[files URLsForDirectory:NSApplicationSupportDirectory inDomains:NSUserDomainMask].firstObject
            URLByAppendingPathComponent:@"Chem Code" isDirectory:YES];

    // A managed local web installation owns both listeners. Never start a second writer.
    NSString *agent = [NSHomeDirectory() stringByAppendingPathComponent:
        @"Library/LaunchAgents/com.chem-code.local-web.plist"];
    NSDictionary *job = [NSDictionary dictionaryWithContentsOfFile:agent];
    if (!environment[@"CHEM_CODE_DESKTOP_DATA"] && !environment[@"CHEM_CODE_DESKTOP_PORT"]
        && [job[@"ProgramArguments"] containsObject:@"chemistry_agent.shared_desktop"]) {
        if (self.monitorWake) {
            // A separately managed web service already owns this workspace.
            [NSApp terminate:nil];
            return;
        }
        NSString *configured = job[@"EnvironmentVariables"][@"CHEM_CODE_DESKTOP_DATA"];
        if (![configured isEqualToString:self.dataDirectory.path]) {
            [self startupError:@"本机网页版与 Mac 工作区位置不一致，请先核对本机服务配置。"];
            return;
        }
        NSString *interpreter = [NSBundle.mainBundle.resourceURL
            URLByAppendingPathComponent:@"Python/bin/python3.11"].path;
        if (![[job[@"ProgramArguments"] firstObject] isEqual:interpreter]) {
            [self startupError:@"请覆盖安装到本机共享服务使用的位置，再从那里打开 Chem Code。"];
            return;
        }
        self.sharedDirectory = [[self.dataDirectory URLByDeletingLastPathComponent]
            URLByAppendingPathComponent:@"Chem Code Shared" isDirectory:YES];
    }
    [self installMenus];
    self.window = [self makeWindowWithSize:NSMakeSize(1280, 820) autosave:MainWindowAutosaveName];
    self.splashView = [[ChemSplashView alloc] initWithFrame:self.window.contentView.bounds];
    self.splashView.openCurrent.target = self;
    [self.window.contentView addSubview:self.splashView];
    if (!self.monitorWake) {
        [self.window makeKeyAndOrderFront:nil];
        [NSApp activateIgnoringOtherApps:YES];
    }

    if (self.sharedDirectory) {
        [self connectSharedUntil:[NSDate dateWithTimeIntervalSinceNow:30]];
        return;
    }
    // A login shell can take up to 1.5s. Keep the splash and Quit responsive.
    // Preserve the original wake intent so an accepted receipt can still be acknowledged.
    BOOL wake = self.monitorWake;
    NSString *home = files.homeDirectoryForCurrentUser.path;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSString *path = ChemWorkerPath(environment, home, ChemLoginShellPaths(environment));
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.stopping) return;
            self.workerPath = path;
            [self startLocalWorkerForWake:wake];
        });
    });
}

- (void)startLocalWorkerForWake:(BOOL)wake {
    if (self.worker || self.stopping) return;
    self.workerWasBackground = wake;
    self.waitingInBackground = NO;
    NSError *error = nil;
    if (![self startWorker:NSProcessInfo.processInfo.environment error:&error]) {
        [self startupError:error.localizedDescription];
        return;
    }
    [self checkWorkspaceUntil:[NSDate dateWithTimeIntervalSinceNow:DesktopStartupTimeout]];
}

- (BOOL)startWorker:(NSDictionary *)environment error:(NSError **)error {
    NSFileManager *files = NSFileManager.defaultManager;
    if (![files createDirectoryAtURL:self.dataDirectory withIntermediateDirectories:YES
                          attributes:@{NSFilePosixPermissions: @0700} error:error]) return NO;
    self.handshakeDirectory = [files.temporaryDirectory URLByAppendingPathComponent:NSUUID.UUID.UUIDString];
    if (![files createDirectoryAtURL:self.handshakeDirectory withIntermediateDirectories:NO
                          attributes:@{NSFilePosixPermissions: @0700} error:error]) return NO;

    NSURL *log = [self.dataDirectory URLByAppendingPathComponent:@"service.log"];
    NSNumber *size = nil;
    [log getResourceValue:&size forKey:NSURLFileSizeKey error:nil];
    if (size.unsignedLongLongValue > 5000000) {
        NSURL *previous = [self.dataDirectory URLByAppendingPathComponent:@"service.previous.log"];
        [files removeItemAtURL:previous error:nil];
        if (![files moveItemAtURL:log toURL:previous error:error]) return NO;
    }
    if (![files fileExistsAtPath:log.path]) {
        [files createFileAtPath:log.path contents:nil attributes:@{NSFilePosixPermissions: @0600}];
    }
    NSFileHandle *stream = [NSFileHandle fileHandleForWritingToURL:log error:error];
    if (!stream || ![stream seekToEndReturningOffset:NULL error:error]) return NO;

    NSTask *worker = [[NSTask alloc] init];
    worker.executableURL = [NSBundle.mainBundle.resourceURL URLByAppendingPathComponent:@"Python/bin/python3.11"];
    worker.arguments = @[@"-I", @"-B", @"-m", @"chemistry_agent.desktop"];
    worker.currentDirectoryURL = self.dataDirectory;
    NSMutableDictionary *child = [environment mutableCopy];
    child[@"PATH"] = self.workerPath;
    child[@"CHEM_CODE_MONITOR_WAKE"] = self.workerWasBackground ? @"1" : @"0";
    child[@"PYTHONDONTWRITEBYTECODE"] = @"1";
    child[@"CHEM_CODE_DESKTOP_DATA"] = self.dataDirectory.path;
    child[@"CHEM_CODE_DESKTOP_PORT"] = self.origin.port.stringValue;
    child[@"CHEM_CODE_DESKTOP_TOKEN"] = self.token;
    child[@"CHEM_CODE_DESKTOP_READY_FILE"] = [self.handshakeDirectory URLByAppendingPathComponent:@"bound"].path;
    worker.environment = child;
    NSPipe *pipe = [NSPipe pipe];
    worker.standardInput = pipe;
    worker.standardOutput = stream;
    worker.standardError = stream;
    __weak ChemCode *owner = self;
    worker.terminationHandler = ^(NSTask *task) {
        dispatch_async(dispatch_get_main_queue(), ^{ [owner workerExited]; });
    };
    BOOL started = [worker launchAndReturnError:error];
    [pipe.fileHandleForReading closeAndReturnError:NULL];
    [stream closeAndReturnError:NULL];
    if (started) {
        self.worker = worker;
        self.workerInput = pipe.fileHandleForWriting;
    }
    return started;
}

- (void)openPendingWork:(id)sender {
    // Let the next verified handshake through, e.g. to respond to an approval.
    self.finishPendingWork = YES;
    self.splashView.openCurrent.hidden = YES;
    self.splashView.status.stringValue = @"正在打开当前工作区…";
}

// Only the first upgrade can encounter a worker with no build identity.
// Newer workers verify the replacement and gracefully exit when idle.
- (void)updateLegacyService:(NSString *)identity until:(NSDate *)deadline {
    if (self.restartingIdentity) {
        if (![identity isEqual:self.restartingIdentity]) {
            [self startupError:@"共享后台仍在使用旧版程序。请检查本机服务的安装位置。"];
            return;
        }
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 300 * NSEC_PER_MSEC),
            dispatch_get_main_queue(), ^{ [self connectSharedUntil:deadline]; });
        return;
    }
    NSTask *task = [[NSTask alloc] init];
    task.executableURL = [NSBundle.mainBundle.resourceURL URLByAppendingPathComponent:@"Python/bin/python3.11"];
    task.arguments = @[@"-I", @"-B", @"-m", @"chemistry_agent.shared_upgrade"];
    task.environment = @{
        @"HOME": NSHomeDirectory(),
        @"CHEM_CODE_DESKTOP_DATA": self.dataDirectory.path,
        @"CHEM_CODE_UPGRADE_IDENTITY": identity,
    };
    if (self.splashView.openCurrent.hidden) self.splashView.status.stringValue = @"正在更新共享后台…";
    self.splashView.status.hidden = NO;
    task.terminationHandler = ^(NSTask *finished) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.stopping || self.reportedError) return;
            if (finished.terminationStatus == 75) {
                self.splashView.status.stringValue = @"后台仍在工作。若先处理任务，完成后请重新打开 Chem Code。";
                self.splashView.openCurrent.hidden = NO;
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC),
                    dispatch_get_main_queue(), ^{
                        [self connectSharedUntil:[NSDate dateWithTimeIntervalSinceNow:30]];
                    });
            } else if (finished.terminationStatus == 0) {
                self.splashView.openCurrent.hidden = YES;
                self.restartingIdentity = identity;
                [self connectSharedUntil:[NSDate dateWithTimeIntervalSinceNow:30]];
            } else {
                [self startupError:@"无法安全更新共享后台。请检查本机服务配置。"];
            }
        });
    };
    NSError *error = nil;
    if (![task launchAndReturnError:&error]) [self startupError:error.localizedDescription];
}

- (void)connectSharedUntil:(NSDate *)deadline {
    if (self.stopping || self.reportedError) return;
    if (deadline.timeIntervalSinceNow <= 0) {
        [self startupError:@"本机共享服务未就绪。请检查登录项中的 Chem Code 本地服务。"];
        return;
    }
    void (^retry)(void) = ^{
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 300 * NSEC_PER_MSEC),
            dispatch_get_main_queue(), ^{ [self connectSharedUntil:deadline]; });
    };
    NSData *manifest = [NSData dataWithContentsOfURL:
        [self.sharedDirectory URLByAppendingPathComponent:@"ready.json"]];
    NSDictionary *info = manifest ? [NSJSONSerialization JSONObjectWithData:manifest
        options:0 error:NULL] : nil;
    if (![info isKindOfClass:NSDictionary.class]
        || ![info[@"root"] isEqual:self.dataDirectory.path]
        || (info[@"build"] && ![info[@"build"] isKindOfClass:NSString.class])
        || ![info[@"identity"] isKindOfClass:NSString.class]
        || [info[@"identity"] length] < 24) {
        retry();
        return;
    }
    // Verify the listening instance before sending the private launch header.
    NSURLRequest *request = [NSURLRequest requestWithURL:
        [self.origin URLByAppendingPathComponent:@"__desktop/identity"]
        cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:2];
    [[self.readiness dataTaskWithRequest:request completionHandler:
        ^(NSData *body, NSURLResponse *response, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (error || ![body isEqualToData:[info[@"identity"] dataUsingEncoding:NSUTF8StringEncoding]]) {
                retry();
                return;
            }
            NSString *build = NSBundle.mainBundle.infoDictionary[@"ChemCodeBuildID"];
            if (build.length && !self.finishPendingWork && ![info[@"build"] length]) {
                [self updateLegacyService:info[@"identity"] until:deadline];
                return;
            }
            if (build.length && !self.finishPendingWork && ![info[@"build"] isEqual:build]) {
                self.splashView.status.stringValue = @"共享后台将在空闲后自动更新。";
                self.splashView.status.hidden = NO;
                self.splashView.openCurrent.hidden = NO;
                // A responding busy worker is healthy. Only a lost connection should time out.
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC),
                    dispatch_get_main_queue(), ^{
                        [self connectSharedUntil:[NSDate dateWithTimeIntervalSinceNow:30]];
                    });
                return;
            }
            self.splashView.openCurrent.hidden = YES;
            NSString *key = [NSString stringWithContentsOfURL:
                [self.sharedDirectory URLByAppendingPathComponent:@"native.key"]
                encoding:NSUTF8StringEncoding error:NULL];
            self.token = [key stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
            if (self.token.length < 32) {
                [self startupError:@"无法读取本机共享服务的连接凭据。"];
                return;
            }
            [self checkWorkspaceUntil:deadline];
        });
    }] resume];
}

- (void)openLocalBrowser:(id)sender {
    if (!self.sharedDirectory || !self.webView) return;
    NSMutableURLRequest *request = [[self launchRequest:@"__desktop/ticket"] mutableCopy];
    request.HTTPMethod = @"POST";
    [[self.readiness dataTaskWithRequest:request completionHandler:
        ^(NSData *body, NSURLResponse *response, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            NSString *ticket = body ? [[NSString alloc] initWithData:body encoding:NSASCIIStringEncoding] : nil;
            NSCharacterSet *valid = [NSCharacterSet characterSetWithCharactersInString:
                @"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"];
            if (error || [(NSHTTPURLResponse *)response statusCode] != 200 || ticket.length != 43
                || [ticket rangeOfCharacterFromSet:valid.invertedSet].location != NSNotFound) {
                [self showLocationMessage:@"无法连接本机网页版，请稍后重试。"];
                return;
            }
            NSString *url = [@"http://127.0.0.1:8768/__pair#" stringByAppendingString:ticket];
            [NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:url]];
        });
    }] resume];
}

- (NSURLRequest *)launchRequest:(NSString *)endpoint {
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:
        [self.origin URLByAppendingPathComponent:endpoint]
        cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:2];
    [request setValue:self.token forHTTPHeaderField:@"X-Chem-Code-Launch"];
    return request;
}

- (void)checkWorkspaceUntil:(NSDate *)deadline {
    NSTask *worker = self.worker;
    if (self.stopping || self.reportedError || self.webView || (!self.sharedDirectory && !worker.running)) return;
    if (deadline.timeIntervalSinceNow <= 0) {
        [self startupError:@"本地服务启动超时。"];
        return;
    }
    if (!self.sharedDirectory && ![NSFileManager.defaultManager fileExistsAtPath:
            [self.handshakeDirectory URLByAppendingPathComponent:@"bound"].path]) {
        [self retryWorkspaceUntil:deadline];
        return;
    }
    [[self.readiness dataTaskWithRequest:[self launchRequest:@"__desktop/ready"]
        completionHandler:^(NSData *body, NSURLResponse *response, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.stopping || self.reportedError || self.webView || worker != self.worker ||
                (!self.sharedDirectory && !worker.running)) return;
            NSHTTPURLResponse *http = (NSHTTPURLResponse *)response;
            if (!error && http.statusCode == 200 && [body isEqualToData:[@"ready" dataUsingEncoding:NSUTF8StringEncoding]]) {
                if (self.monitorWake) {
                    self.waitingInBackground = YES;
                    [self checkMonitorActivity];
                    return;
                }
                [self removeHandshake];
                WKWebViewConfiguration *configuration = [self workspaceWebConfiguration];
                if (!configuration) return;
                self.webView = [self makeWebView:configuration forWindow:self.window];
                self.webView.translatesAutoresizingMaskIntoConstraints = NO;
                if (self.splashView) {
                    [self.window.contentView addSubview:self.webView positioned:NSWindowBelow relativeTo:self.splashView];
                } else {
                    [self.window.contentView addSubview:self.webView];
                }
                NSView *content = self.window.contentView;
                NSLayoutGuide *layout = self.window.contentLayoutGuide;
                [NSLayoutConstraint activateConstraints:@[
                    [self.webView.topAnchor constraintEqualToAnchor:layout.topAnchor],
                    [self.webView.leadingAnchor constraintEqualToAnchor:content.leadingAnchor],
                    [self.webView.trailingAnchor constraintEqualToAnchor:content.trailingAnchor],
                    [self.webView.bottomAnchor constraintEqualToAnchor:content.bottomAnchor],
                ]];
                [self.webView loadRequest:[self launchRequest:@"__desktop/start"]];
            } else {
                [self retryWorkspaceUntil:deadline];
            }
        });
    }] resume];
}

- (void)checkMonitorActivity {
    if (self.stopping || !self.monitorWake || !self.worker.running) return;
    [[self.readiness dataTaskWithRequest:[self launchRequest:@"__desktop/monitor"]
        completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            // Reopening from Finder wins even if an idle response was in flight.
            if (!self.monitorWake || self.stopping || !self.worker.running) return;
            NSString *status = nil;
            if (!error && [(NSHTTPURLResponse *)response statusCode] == 200) {
                status = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
            }
            if ([status isEqual:@"idle"]) {
                // terminate: spins a nested AppKit loop for NSTerminateLater.
                // Let the current main-queue block return first so workerExited
                // can deliver the reply on that same queue.
                [self performSelector:@selector(endMonitorWake) withObject:nil afterDelay:0];
                return;
            }
            if ([status isEqual:@"approval"] && !self.needsApproval) {
                self.needsApproval = YES;
                [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
                NSApp.dockTile.badgeLabel = @"!";
                [NSApp requestUserAttention:NSInformationalRequest];
            }
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC),
                dispatch_get_main_queue(), ^{ [self checkMonitorActivity]; });
        });
    }] resume];
}

- (void)endMonitorWake {
    if (self.monitorWake && !self.stopping) [NSApp terminate:nil];
}

- (void)retryWorkspaceUntil:(NSDate *)deadline {
    NSTask *worker = self.worker;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 200 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        if (worker == self.worker) [self checkWorkspaceUntil:deadline];
    });
}

- (void)removeHandshake {
    if (self.handshakeDirectory) {
        [NSFileManager.defaultManager removeItemAtURL:self.handshakeDirectory error:nil];
        self.handshakeDirectory = nil;
    }
}

- (void)dismissSplash {
    if (!self.splashView) return;
    ChemSplashView *splash = self.splashView;
    self.splashView = nil;
    [splash.indicator stopAnimation:nil];
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
        context.duration = 0.14;
        splash.animator.alphaValue = 0.0;
    } completionHandler:^{
        [splash removeFromSuperview];
    }];
}

- (void)workerExited {
    NSTask *finished = self.worker;
    [self removeHandshake];
    [self.workerInput closeFile];
    self.workerInput = nil;
    self.worker = nil;
    if (self.stopping) {
        [NSApp replyToApplicationShouldTerminate:YES];
    } else if (self.workerWasBackground && !self.webView && !self.reportedError &&
               finished.terminationReason == NSTaskTerminationReasonExit && finished.terminationStatus == 0) {
        // An expired wake exits normally before binding a port. A concurrent Finder
        // launch still needs a foreground worker, exactly once, with no replay.
        if (self.monitorWake) [self performSelector:@selector(endMonitorWake) withObject:nil afterDelay:0];
        else [self startLocalWorkerForWake:NO];
    } else {
        [self startupError:[NSString stringWithFormat:@"本地服务已退出。若端口 %@ 已被占用，请查看日志。", self.origin.port]];
    }
}

- (void)startupError:(NSString *)detail {
    if (self.reportedError) return;
    self.reportedError = YES;
    [self removeHandshake];
    if (self.monitorWake) {
        NSLog(@"Chem Code monitor launch deferred: %@", detail);
        [self performSelector:@selector(endMonitorWake) withObject:nil afterDelay:0];
        return;
    }
    [self presentStartupError:detail];
    // A timeout can arrive on the main dispatch queue. NSTerminateLater needs
    // that queue free to receive the Python worker's termination callback.
    [self performSelector:@selector(finishFailedStartup) withObject:nil afterDelay:0];
}

- (void)presentStartupError:(NSString *)detail {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = @"Chem Code 无法运行";
    alert.informativeText = detail ?: @"本地服务未能启动。";
    [alert addButtonWithTitle:@"退出"];
    if (self.dataDirectory) [alert addButtonWithTitle:@"查看日志"];
    if ([alert runModal] == NSAlertSecondButtonReturn) {
        [[NSWorkspace sharedWorkspace] activateFileViewerSelectingURLs:
            @[[self.dataDirectory URLByAppendingPathComponent:@"service.log"]]];
    }
}

- (void)finishFailedStartup {
    if (self.reportedError && !self.stopping) [NSApp terminate:nil];
}

- (BOOL)confirmDisconnect:(NSUInteger)count {
    if (!count || self.stopping) return YES;
    NSAlert *alert = [NSAlert new];
    alert.messageText = [NSString stringWithFormat:@"断开 %lu 个 SSH 终端？", (unsigned long)count];
    alert.informativeText = @"交互式命令可能会中断。已提交到 Slurm 的独立作业通常会继续运行。";
    [alert addButtonWithTitle:@"取消"];
    [alert addButtonWithTitle:@"断开连接"];
    return [alert runModal] == NSAlertSecondButtonReturn;
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    NSUInteger connections = self.webView.terminalConnections;
    for (NSWindow *popup in self.popups) connections += [self webViewForWindow:popup].terminalConnections;
    if (![self confirmDisconnect:connections]) return NSTerminateCancel;
    NSTask *worker = self.worker;
    self.stopping = YES;
    if (!worker.running) return NSTerminateNow;
    [self.workerInput closeFile];
    self.workerInput = nil;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 12 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (worker.running) kill(worker.processIdentifier, SIGKILL);
    });
    return NSTerminateLater;
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)visible {
    if (self.monitorWake) {
        self.monitorWake = NO;
        NSApp.dockTile.badgeLabel = nil;
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
        if (self.workerWasBackground && !self.worker) {
            // Reopen can also arrive between workerExited and the deferred quit.
            self.reportedError = NO;
            [self startLocalWorkerForWake:NO];
        } else if (self.waitingInBackground) {
            [self checkWorkspaceUntil:[NSDate dateWithTimeIntervalSinceNow:DesktopStartupTimeout]];
        }
        [NSApp activate];
    }
    [self.window makeKeyAndOrderFront:nil];
    return YES;
}

@end
