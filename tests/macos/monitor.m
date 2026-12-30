// Exercise real AppKit menu actions on a temporary profile, without SSH or launchd.
#define main ChemMonitorAppMain
#import "../../desktop/macos/monitor/ChemCodeMonitor.m"
#undef main

static NSDictionary *job(NSString *jobID, NSString *state, NSString *submitted) {
    NSMutableDictionary *row = [@{@"id":jobID, @"state":state, @"submitted":submitted,
        @"name":@"Example", @"partition":@"gpu"} mutableCopy];
    if ([state isEqual:@"COMPLETED"]) row[@"ended"] = @"2026-12-27T10:00:00";
    return row;
}

static NSDictionary *sample(NSArray *jobs, NSArray *recent) {
    return @{@"account":@"test", @"jobs":jobs, @"recent":recent};
}

static void testLedger(void) {
    NSString *first = @"2026-12-27T09:00:00", *second = @"2026-12-27T10:10:00";
    NSDictionary *run = job(@"32", @"RUNNING", first);
    NSDictionary *waiting = job(@"32_4", @"PENDING", first);
    NSDictionary *done = job(@"32", @"COMPLETED", first);
    NSDictionary *row = CCObserved(nil, @"nd2", sample(@[run, waiting], @[]), 100);
    NSCAssert([CCCounts(row) isEqual:@"1 运行 · 1 排队"], @"separate counts");
    NSCAssert(CCValidRecord(row, @"nd2") && !CCValidRecord(row, @"nd3"), @"restore only same node");
    NSCAssert(!CCStale(row, 60, 160) && CCStale(row, 60, 220), @"record freshness");
    NSDictionary *offline = CCObserved(row, @"nd2", @{@"error":@"timeout"}, 161);
    NSCAssert(CCStale(offline, 60, 161) && [offline[@"jobs"] count] == 2, @"offline retains data");
    NSCAssert(!CCObserved(row, @"nd3", nil, 161)[@"jobs"], @"different alias");
    NSDictionary *missing = CCObserved(offline, @"nd2", sample(@[waiting], @[@{}]), 220);
    NSCAssert(![missing[@"accounting"] boolValue] && [missing[@"unconfirmed"] count] == 1,
        @"missing accounting cannot prove completion");
    NSCAssert([missing[@"accounted"] integerValue] == 100, @"retry full lookback");
    NSDictionary *history = CCObserved(missing, @"nd2", sample(@[waiting], @[done]), 280);
    NSCAssert(![history[@"unconfirmed"] count] && [history[@"recent"] count] == 1, @"late entry");
    NSDictionary *requeued = CCObserved(history, @"nd2", sample(@[run, waiting], @[done]), 340);
    NSCAssert(![requeued[@"recent"] count], @"squeue takes precedence");
    NSDictionary *reuse = CCObserved(history, @"nd2", sample(@[job(@"32", @"PENDING", second)], @[done]), 340);
    NSCAssert([reuse[@"recent"] count] == 1 && [reuse[@"pending"] intValue] == 1, @"job id reuse");
    NSMutableDictionary *damaged = [history mutableCopy];
    damaged[@"jobs"] = @[NSNull.null];
    NSCAssert(!CCValidRecord(damaged, @"nd2"), @"ignore malformed persisted cache");
    NSDictionary *fresh = CCObserved(history, @"nd2", @{@"account":@"other", @"jobs":@[]}, 321);
    NSCAssert(![fresh[@"recent"] count] && ![fresh[@"unconfirmed"] count], @"isolate accounts");
    NSCAssert([CCDisplay(@"job\nX", 16) isEqual:@"job X"], @"keep job names on one line");
}

@interface FixtureMonitor : CCMonitor
@property(nonatomic) NSUInteger reads;
@property(nonatomic) BOOL runningDesktop;
@property(nonatomic) NSUInteger launches;
@property(nonatomic, copy) NSString *nonce;
@end
@implementation FixtureMonitor
- (void)query:(NSString *)host {
    self.reads++;
    self.records[host] = CCObserved(self.records[host], self.targets[host],
        sample(@[job(@"3", @"RUNNING", @"2026-12-27T09:00:00")], @[]), now());
}
- (NSURL *)loginFile {
    return [self.root URLByAppendingPathComponent:@"test.plist"];
}
- (BOOL)desktopRunning { return self.runningDesktop; }
- (NSURL *)configuredWorkspace { return self.root; }
- (NSURL *)desktopApp { return [self.root URLByAppendingPathComponent:@"test.app"]; }
- (void)launchDesktop:(NSString *)nonce {
    NSWorkspaceOpenConfiguration *config = self.wakeConfiguration;
    NSCAssert(!config.activates && !config.promptsUserIfNeeded && !config.addsToRecentItems, @"silent launch");
    NSCAssert([config.environment[@"CHEM_CODE_MONITOR_WAKE"] isEqual:@"1"], @"background environment");
    NSDictionary *request = CCReadObject([self.folder URLByAppendingPathComponent:@"wake-request.json"]);
    NSDictionary *snapshot = CCReadObject([self.folder URLByAppendingPathComponent:@"snapshot.json"]);
    NSCAssert([request[@"nonce"] isEqual:nonce] && [request[@"keys"] count], @"request persisted before launch");
    for (NSString *key in request[@"keys"]) {
        BOOL found = NO;
        for (NSDictionary *row in [snapshot[@"hosts"] allValues]) {
            if ([[row[@"confirmed"] valueForKey:@"key"] containsObject:key]) found = YES;
        }
        NSCAssert(found, @"fresh evidence persisted before launch");
    }
    self.nonce = nonce;
    self.launches++;
}
@end

static NSMutableDictionary *registration(void) {
    return [@{@"key":NSUUID.UUID.UUIDString.lowercaseString, @"host":@"nd2", @"alias":@"nd2", @"job_id":@"32",
        @"submitted":@"2026-12-27T09:00:00", @"name":@"", @"source":@"follow", @"user":@"test",
        @"on_failure":@YES, @"resume_at":@0, @"project":@"研究方案"} mutableCopy];
}

static NSMutableDictionary *member(NSString *batch, NSString *jobID, NSInteger count) {
    NSMutableDictionary *entry = registration();
    [entry addEntriesFromDictionary:@{@"source":@"batch", @"batch_id":batch, @"job_id":jobID,
        @"batch_size":@(count), @"on_failure":@NO}];
    return entry;
}

static NSDictionary *resultFor(NSDictionary *entry, NSString *state) {
    NSMutableDictionary *result = [job(entry[@"job_id"], state, entry[@"submitted"]) mutableCopy];
    result[@"ended"] = @"2026-12-27T10:00:00";
    result[@"exitCode"] = [state isEqual:@"COMPLETED"] ? @"0:0" : @"1:0";
    return result;
}

static void captureFixture(NSURL *folder) {
    if (!getenv("CHEM_CODE_MONITOR_CAPTURE_FIXTURE")) return;
    NSMutableDictionary *fixture = [NSMutableDictionary dictionary];
    for (NSString *path in @[@"manifest.json", @"snapshot.json", @"wake-request.json", @"preferences.json"]) {
        fixture[path] = CCReadObject([folder URLByAppendingPathComponent:path]);
    }
    NSData *encoded = [NSJSONSerialization dataWithJSONObject:fixture options:0 error:nil];
    [NSFileHandle.fileHandleWithStandardOutput writeData:encoded];
    [NSFileHandle.fileHandleWithStandardOutput writeData:[@"\n" dataUsingEncoding:NSUTF8StringEncoding]];
}

static void testIdentity(void) {
    NSMutableDictionary *entry = registration();
    NSMutableDictionary *finished = [job(@"32", @"COMPLETED", entry[@"submitted"]) mutableCopy];
    NSDictionary *record = CCObserved(nil, @"nd2", sample(@[], @[finished]), 200);
    NSCAssert(CCConfirmed(@[entry], @"nd2", @"nd2", record, @[finished], 201).count == 1, @"verified follow job");
    NSCAssert(!CCConfirmed(@[entry], @"nd3", @"nd2", record, @[finished], 201).count, @"wrong host");
    NSCAssert(!CCConfirmed(@[entry], @"nd2", @"nd3", record, @[finished], 201).count, @"changed alias");
    NSCAssert(!CCConfirmed(@[entry], @"nd2", @"nd2", record, @[finished], 270).count, @"stale");
    NSCAssert(!CCConfirmed(@[entry], @"nd2", @"nd2", record, @[], 201).count, @"no historical fallback");
    NSCAssert(!CCConfirmed(@[entry], @"nd2", @"nd2", CCObserved(record, @"nd2", nil, 202),
        @[finished], 203).count, @"connection lost");
    for (NSString *field in @[@"user", @"job_id", @"submitted"]) {
        id saved = entry[field];
        entry[field] = @"mismatch";
        NSCAssert(!CCConfirmed(@[entry], @"nd2", @"nd2", record, @[finished], 201).count, @"identity mismatch");
        entry[field] = saved;
    }
    entry[@"resume_at"] = @300;
    NSCAssert(!CCConfirmed(@[entry], @"nd2", @"nd2", record, @[finished], 201).count, @"snoozed");
    entry[@"resume_at"] = @0;
    entry[@"on_failure"] = @NO;
    finished[@"state"] = @"FAILED";
    NSCAssert(!CCConfirmed(@[entry], @"nd2", @"nd2", record, @[finished], 201).count, @"failure opted out");
    finished[@"state"] = @"COMPLETED";
    finished[@"exitCode"] = @"9:0";
    NSCAssert(!CCConfirmed(@[entry], @"nd2", @"nd2", record, @[finished], 201).count, @"nonzero exit");
    entry[@"on_failure"] = @YES;
    finished[@"state"] = @"OUT_OF_MEMORY";
    NSCAssert(CCConfirmed(@[entry], @"nd2", @"nd2", record, @[finished], 201).count == 1, @"failure opted in");
    finished[@"id"] = @"32_7";
    NSCAssert(!CCConfirmed(@[entry], @"nd2", @"nd2", record, @[finished], 201).count, @"follow exact element");
    entry[@"source"] = @"plan";
    entry[@"submitted"] = @"";
    entry[@"name"] = [@"chem-" stringByAppendingString:NSUUID.UUID.UUIDString.lowercaseString];
    NSCAssert(!CCConfirmed(@[entry], @"nd2", @"nd2", record, @[finished], 201).count, @"wrong attempt");
    finished[@"name"] = entry[@"name"];
    NSCAssert(CCConfirmed(@[entry], @"nd2", @"nd2", record, @[finished], 201).count == 1, @"owned array");
    NSDictionary *live = job(@"32_8", @"PENDING", finished[@"submitted"]);
    NSDictionary *partial = CCObserved(nil, @"nd2", sample(@[live], @[finished]), 200);
    NSCAssert(!CCConfirmed(@[entry], @"nd2", @"nd2", partial, @[finished], 201).count, @"array not complete");
    finished[@"state"] = @"RUNNING";
    NSCAssert(!CCConfirmed(@[entry], @"nd2", @"nd2", record, @[finished], 201).count, @"terminal required");
}

static NSURL *testDirectory(NSURL *root, NSString *name) {
    NSURL *folder = [root URLByAppendingPathComponent:name];
    [NSFileManager.defaultManager createDirectoryAtURL:folder withIntermediateDirectories:YES attributes:nil error:nil];
    return folder;
}

static void testWakeLedger(NSURL *folder) {
    CCWakeLedger *ledger = [[CCWakeLedger alloc] initWithFolder:folder];
    NSString *key = NSUUID.UUID.UUIDString.lowercaseString;
    NSDictionary *first = [ledger begin:@[key, key] at:10];
    NSCAssert([first[@"keys"] count] == 1, @"batch deduplication");
    ledger = [[CCWakeLedger alloc] initWithFolder:folder];
    NSCAssert(![ledger begin:@[key] at:15], @"pending survives restart");
    NSURL *ack = [folder URLByAppendingPathComponent:@"wake-ack.json"];
    CCWriteObject(ack, @{@"version":@1, @"nonce":NSUUID.UUID.UUIDString, @"received":@16});
    [ledger checkAt:20];
    NSCAssert(ledger.pending && !ledger.lastWake, @"wrong nonce");
    [ledger checkAt:100];
    NSCAssert(!ledger.pending && ![ledger begin:@[key] at:159], @"timeout then backoff");
    NSDictionary *second = [ledger begin:@[key] at:160];
    [ledger fail:first[@"nonce"] reason:@"stale" at:161];
    NSCAssert([ledger.pending[@"nonce"] isEqual:second[@"nonce"]], @"stale callback ignored");
    [ledger fail:second[@"nonce"] reason:@"failure" at:161];
    NSCAssert(![ledger begin:@[key] at:340], @"second backoff");
    NSDictionary *third = [ledger begin:@[key] at:341];
    [ledger fail:third[@"nonce"] reason:@"failure" at:342];
    ledger = [[CCWakeLedger alloc] initWithFolder:folder];
    NSCAssert(![ledger begin:@[key] at:20000] && ledger.history.count == 3, @"manual after three errors");
    [ledger resetFailures];
    NSDictionary *manual = [ledger begin:@[key] at:20001];
    CCWriteObject(ack, @{@"version":@1, @"nonce":manual[@"nonce"], @"received":@20002});
    [ledger checkAt:20003];
    ledger = [[CCWakeLedger alloc] initWithFolder:folder];
    [ledger resetFailures];
    NSCAssert(ledger.lastWake == 20002 && ![ledger begin:@[key] at:30000], @"accepted once across restarts");
    NSString *key2 = NSUUID.UUID.UUIDString.lowercaseString;
    NSString *key3 = NSUUID.UUID.UUIDString.lowercaseString;
    NSString *key4 = NSUUID.UUID.UUIDString.lowercaseString;
    NSDictionary *batch = [ledger begin:@[key, key2, key3] at:40000];
    NSCAssert([batch[@"keys"] count] == 2 && ![ledger begin:@[key4] at:40010], @"pending batch never expands");
    CCWriteObject(ack, @{@"version":@1, @"nonce":batch[@"nonce"], @"received":@40069, @"keys":@[key2]});
    [ledger checkAt:40070];
    ledger = [[CCWakeLedger alloc] initWithFolder:folder];
    NSCAssert([[ledger status:key2][@"accepted"] boolValue] && ![[ledger status:key3][@"accepted"] boolValue] &&
        ![ledger status:key4], @"partial ACK applies only to confirmed keys");
    NSDictionary *later = [ledger begin:@[key, key2, key3, key4] at:40071];
    NSCAssert([later[@"keys"] isEqual:@[key4]], @"new key not delayed by another key's failure");
    CCWriteObject(ack, @{@"version":@1, @"nonce":later[@"nonce"], @"received":@40072, @"keys":@[key4]});
    [ledger checkAt:40073];
    NSDictionary *retry = [ledger begin:@[key, key2, key3, key4] at:40130];
    NSCAssert([retry[@"keys"] isEqual:@[key3]], @"only the unacknowledged key may retry");
    CCWriteObject([folder URLByAppendingPathComponent:@"wake-state.json"], @{@"version":@1, @"history":@[@42]});
    ledger = [[CCWakeLedger alloc] initWithFolder:folder];
    NSCAssert(ledger.problem && ![ledger begin:@[key] at:30000], @"corrupt ledger fails closed");
}

static void testMenu(NSURL *root) {
    NSFileManager *files = NSFileManager.defaultManager;
    NSURL *dir = [root URLByAppendingPathComponent:@"platform/environments"];
    [files createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil];
    NSURL *registry = [dir URLByAppendingPathComponent:@"registry.json"];
    NSDictionary *input = @{@"environments":@[
        @{@"id":@"nd2", @"enabled":@YES, @"transport":@"ssh"},
        @{@"id":@"nd3", @"enabled":@YES, @"transport":@"ssh", @"ssh_alias":@"hpc3"},
        @{@"id":@"nd4", @"enabled":@NO, @"transport":@"ssh"},
        @{@"id":@"other", @"enabled":@YES, @"transport":@"ssh", @"ssh_alias":@"-bad"},
        @{@"id":@"deleted", @"enabled":@YES, @"removed":@YES, @"transport":@"ssh"},
        @{@"id":@"managed", @"enabled":@YES, @"transport":@"ssh"}
    ]};
    CCWriteObject(registry, input);
    NSURL *connections = [root URLByAppendingPathComponent:@"platform/ssh/connections"];
    [files createDirectoryAtURL:connections withIntermediateDirectories:YES attributes:nil error:nil];
    CCWriteObject([connections URLByAppendingPathComponent:@"ex.json"], @{@"shell_alias":@"managed"});
    FixtureMonitor *app = [FixtureMonitor new];
    app.root = root;
    app.folder = root;
    app.records = [NSMutableDictionary dictionary];
    app.requests = [NSMutableDictionary dictionary];
    app.targets = [CCMonitorHosts(root) mutableCopy];
    app.interval = 60;
    NSCAssert(app.targets.count == 2 && [app.targets[@"nd3"] isEqual:@"hpc3"], @"only enabled aliases");
    [app refresh:nil];
    NSMenu *menu = [[NSMenu alloc] initWithTitle:@"test"];
    [app menuNeedsUpdate:menu];
    app.overview = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 464, 160)
        styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:YES];
    [app updateOverview];
    NSScrollView *list = (NSScrollView *)app.overview.contentView.subviews.firstObject;
    NSCAssert([list isKindOfClass:NSScrollView.class] && [list.documentView subviews].count == 6,
        @"two accessible host rows");
    NSButton *node = [list.documentView subviews].firstObject;
    NSCAssert([node.identifier isEqual:@"nd2"] && node.action == @selector(showJobs:), @"linked details");
    NSMenu *pages = [[NSMenu alloc] initWithTitle:@"test pagination"];
    NSMutableArray *longQueue = [NSMutableArray array];
    for (int i = 1; i <= 69; i++) {
        [longQueue addObject:job(@(i).stringValue, @"COMPLETED", @"2026-12-27T09:00:00")];
    }
    [app addJobs:longQueue title:@"最近结束" menu:pages];
    NSMenu *last = [pages itemWithTitle:@"最近结束  61–69"].submenu;
    NSCAssert(last && !last.numberOfItems, @"lazy page");
    [app menuNeedsUpdate:last];
    NSCAssert(last.numberOfItems == 9 && [last.itemArray.lastObject.representedObject isEqual:@"69"],
        @"every job is reachable");
    NSCAssert(app.reads == 2 && [menu itemWithTitle:@"监控服务器"].submenu.numberOfItems == 2, @"host selection");
    NSMenuItem *third = [[menu itemWithTitle:@"监控服务器"].submenu itemWithTitle:@"nd3"];
    NSCAssert(third.state == NSControlStateValueOn, @"checkmark");
    [app togglePause:nil];
    [app didWake:nil];
    [app updateOverview];
    list = (NSScrollView *)app.overview.contentView.subviews.firstObject;
    NSTextField *status = [list.documentView subviews][1];
    NSCAssert([status.stringValue isEqual:@"已暂停"], @"overview respects pause");
    NSCAssert(app.paused && app.reads == 2, @"wake respects pause");
    [app toggleHost:third];
    [app chooseInterval:[[menu itemWithTitle:@"刷新间隔"].submenu itemWithTitle:@"5 分钟"]];
    NSDictionary *prefs = CCReadObject([root URLByAppendingPathComponent:@"preferences.json"]);
    NSCAssert([prefs[@"hosts"] count] == 1 && [prefs[@"interval"] intValue] == 300 &&
        [prefs[@"paused"] boolValue] && !app.records[@"nd3"], @"persist changes");
    [app togglePause:nil];
    NSCAssert(app.reads == 3 && !app.paused, @"resume selected host");
    [app toggleHost:third];
    NSCAssert(app.reads == 5 && app.records.count == 2, @"both selected");
    [@{@"Label":HelperID, @"ProgramArguments":@[NSBundle.mainBundle.executablePath]}
        writeToURL:app.loginFile error:nil];
    [app toggleLogin:nil];
    NSCAssert(![files fileExistsAtPath:app.loginFile.path], @"login off");
    [app toggleLogin:nil];
    NSCAssert([files fileExistsAtPath:app.loginFile.path], @"login back on");
    CCWriteObject(registry, @{@"environments":@[]});
    [app didWake:nil];
    NSCAssert(app.reads == 5 && !app.records.count, @"removed nodes must not be contacted");
    [app.timer invalidate];
}

static void testWakeHandoff(NSURL *root) {
    NSURL *registry = [testDirectory(root, @"platform/environments") URLByAppendingPathComponent:@"registry.json"];
    CCWriteObject(registry, @{@"environments":@[
        @{@"id":@"nd2", @"enabled":@YES, @"transport":@"ssh"},
        @{@"id":@"nd3", @"enabled":@YES, @"transport":@"ssh"}]});
    FixtureMonitor *app = [FixtureMonitor new];
    app.root = root;
    app.folder = testDirectory(root, @"monitor-assistant");
    app.records = [NSMutableDictionary dictionary];
    app.requests = [NSMutableDictionary dictionary];
    app.targets = [CCMonitorHosts(root) mutableCopy];
    app.interval = 60;
    NSURL *manifest = [app.folder URLByAppendingPathComponent:@"manifest.json"];
    NSString *problem = nil;
    NSMutableDictionary *first = registration(), *second = registration(), *unsafe = registration();
    second[@"host"] = second[@"alias"] = @"nd3";
    unsafe[@"job_id"] = @"12;echo unsafe";
    CCWriteObject(manifest, @{@"version":@1, @"updated":@(now()), @"entries":@[unsafe, first, first, second]});
    NSArray *parsed = CCWakeEntries(app.folder, now(), &problem);
    NSCAssert(problem && parsed.count == 1 && [parsed.firstObject isEqual:second], @"invalid / duplicate entries excluded");
    chmod(manifest.fileSystemRepresentation, 0644);
    NSCAssert(!CCWakeEntries(app.folder, now(), nil).count, @"world-readable manifest rejected");
    chmod(manifest.fileSystemRepresentation, 0600);
    NSDictionary *list = @{@"version":@1, @"updated":@(now()), @"entries":@[first, second]};
    CCWriteObject(manifest, list);
    [app refresh:nil];
    NSCAssert([[app watchedIDs:@"nd2" alias:@"nd2" batches:NO] isEqual:@"32"], @"send only needed job ids");
    NSCAssert(![app watchedIDs:@"nd2" alias:@"nd3" batches:NO].length, @"no stale alias");
    NSURL *info = [testDirectory(app.desktopApp, @"Contents") URLByAppendingPathComponent:@"Info.plist"];
    [@{@"CFBundleIdentifier":@"wrong", @"ChemCodeWakeProtocol":@1} writeToURL:info error:nil];
    NSCAssert(app.launchIssue, @"wrong bundle id");
    [@{@"CFBundleIdentifier":DesktopID} writeToURL:info error:nil];
    NSCAssert(app.launchIssue, @"older desktop cannot silently wake");
    [@{@"CFBundleIdentifier":DesktopID, @"ChemCodeWakeProtocol":@1} writeToURL:info error:nil];
    NSCAssert(!app.launchIssue, @"compatible desktop");
    NSDictionary *done = job(@"32", @"COMPLETED", first[@"submitted"]);
    NSDictionary *confirmed = sample(@[], @[done]);
    [app observe:confirmed host:@"nd2" alias:@"nd2"];
    CCWriteObject(manifest, @{@"version":@1, @"updated":@(now()), @"entries":@[]});
    [app finishSampling];
    NSCAssert(!app.launches, @"registration revoked while polling");
    CCWriteObject(manifest, list);
    [app toggleWake:nil];
    [app observe:confirmed host:@"nd2" alias:@"nd2"];
    [app finishSampling];
    NSCAssert(!app.launches && app.wakeDisabled && ![app watchedIDs:@"nd2" alias:@"nd2" batches:NO].length,
        @"opt-out preserves queue only");
    [app toggleWake:nil];
    [app togglePause:nil];
    [app observe:confirmed host:@"nd2" alias:@"nd2"];
    [app finishSampling];
    NSCAssert(!app.launches && !app.wakeDisabled && app.paused, @"monitor paused");
    [app togglePause:nil];
    app.runningDesktop = YES;
    [app observe:confirmed host:@"nd2" alias:@"nd2"];
    [app finishSampling];
    NSCAssert(!app.launches && !app.ledger.pending, @"never disturb active desktop");
    app.runningDesktop = NO;
    [app observe:sample(@[], @[]) host:@"nd2" alias:@"nd2"];
    [app finishSampling];
    NSCAssert(!app.launches && [app.records[@"nd2"][@"recent"] count], @"cached history is not a wake signal");
    [app observe:confirmed host:@"nd2" alias:@"nd2"];
    [app observe:confirmed host:@"nd3" alias:@"nd3"];
    [app finishSampling];
    NSCAssert(app.launches == 1 && [app.ledger.pending[@"keys"] count] == 2, @"one launch for both hosts");
    captureFixture(app.folder);
    CCWriteObject([app.folder URLByAppendingPathComponent:@"wake-ack.json"],
        @{@"version":@1, @"received":@(now()), @"nonce":app.nonce, @"keys":@[first[@"key"], second[@"key"]]});
    [app observe:confirmed host:@"nd2" alias:@"nd2"];
    [app finishSampling];
    NSCAssert(app.ledger.lastWake && !app.ledger.pending && app.launches == 1, @"deduplicated ACK");
    NSDictionary *snapshot = CCReadObject([app.folder URLByAppendingPathComponent:@"snapshot.json"]);
    for (NSString *field in @[@"wake_enabled", @"wake_waiting_ack", @"paused", @"running"]) {
        NSCAssert(CFGetTypeID((__bridge CFTypeRef)snapshot[field]) == CFBooleanGetTypeID(), @"JSON boolean wire type");
    }
    NSCAssert([snapshot[@"wake_enabled"] boolValue] && [snapshot[@"last_wake"] doubleValue] &&
        ![snapshot[@"wake_error"] length], @"snapshot exposes real launch outcome");
    NSMenu *menu = [[NSMenu alloc] initWithTitle:@"menu"];
    [app menuNeedsUpdate:menu];
    NSMenu *wake = [menu itemWithTitle:@"主对话接续"].submenu;
    NSCAssert([wake itemWithTitle:@"自动接续"].state == NSControlStateValueOn &&
        [wake itemWithTitle:@"接续记录"].submenu.numberOfItems == 1, @"visible settings and handoff receipt");
    NSPredicate *projectName = [NSPredicate predicateWithFormat:@"title CONTAINS %@", @"研究方案"];
    NSCAssert([wake.itemArray filteredArrayUsingPredicate:projectName].count == 2, @"Chinese project title preserved");
    [app.timer invalidate];
    [app.ackTimer invalidate];
}

static void testBatchManifest(NSURL *folder) {
    NSURL *manifest = [folder URLByAppendingPathComponent:@"manifest.json"];
    NSString *batch = NSUUID.UUID.UUIDString.lowercaseString;
    NSDictionary *one = member(batch, @"71", 2);
    NSDictionary *ordinary = registration();
    for (NSDictionary *change in @[
            @{@"user":@"other"}, @{@"alias":@"new"}, @{@"host":@"nd3"}, @{@"job_id":@"71"},
            @{@"batch_size":@1}, @{@"batch_size":@2.5}, @{@"batch_size":@YES}, @{@"report_after":@(-1)},
            @{@"batch_attempt":@1}, @{@"batch_attempt":@(-1)}, @{@"batch_attempt":@YES}, @{@"batch_attempt":@"0"},
            @{@"report_after":@"0"}, @{@"batch_id":@"not-uuid"}, @{@"submitted":@""},
            @{@"key":one[@"key"]}, @{@"source":@"follow"}]) {
        NSMutableDictionary *two = member(batch, @"72", 2);
        [two addEntriesFromDictionary:change];
        CCWriteObject(manifest, @{@"version":@1, @"updated":@100, @"entries":@[one, ordinary, two]});
        NSString *error = nil;
        NSArray *entries = CCWakeEntries(folder, 101, &error);
        NSCAssert(error && entries.count == 1 && [entries.firstObject isEqual:ordinary],
            @"invalid member never weakens another batch or stalls ordinary jobs");
    }
    CCWriteObject(manifest, @{@"version":@1, @"updated":@100, @"entries":@[one]});
    NSCAssert(!CCWakeEntries(folder, 100, nil).count, @"an incomplete batch cannot be shortened locally");
    NSMutableDictionary *only = member(batch, @"71", 1);
    CCWriteObject(manifest, @{@"version":@1, @"updated":@100, @"entries":@[only]});
    NSCAssert(CCWakeEntries(folder, 100, nil).count == 1, @"one remaining manifest member is a valid group");
    NSMutableDictionary *two = member(batch, @"72", 2);
    two[@"batch_attempt"] = @0;
    CCWriteObject(manifest, @{@"version":@1, @"updated":@100, @"entries":@[one, two]});
    NSCAssert(CCWakeEntries(folder, 100, nil).count == 2, @"generation zero is backward compatible");
}

static void testBatchLease(NSURL *folder) {
    NSString *batch = NSUUID.UUID.UUIDString.lowercaseString;
    NSDictionary *one = member(batch, @"71", 2), *two = member(batch, @"72_3", 2);
    NSDictionary *ordinary = registration();
    NSArray *entries = @[one, two, ordinary];
    CCWakeLedger *ledger = [[CCWakeLedger alloc] initWithFolder:folder];
    NSDictionary *first = [ledger begin:[entries valueForKey:@"key"] entries:entries at:10];
    NSCAssert([first[@"keys"] count] == 3 && !first[@"batches"], @"public wire format unchanged");
    NSURL *ack = [folder URLByAppendingPathComponent:@"wake-ack.json"];
    ledger = [[CCWakeLedger alloc] initWithFolder:folder];
    [ledger checkAt:12];
    NSCAssert(ledger.pending && ![ledger begin:[entries valueForKey:@"key"] entries:entries at:13],
        @"batch lease survives restart");
    CCWriteObject(ack, @{@"version":@1, @"nonce":first[@"nonce"], @"received":@15,
        @"keys":@[one[@"key"], ordinary[@"key"]]});
    [ledger checkAt:16];
    NSCAssert(![[ledger status:one[@"key"]][@"accepted"] boolValue] &&
        [[ledger status:ordinary[@"key"]][@"accepted"] boolValue], @"partial batch ack cannot suppress remaining keys");
    ledger = [[CCWakeLedger alloc] initWithFolder:folder];
    NSCAssert(![ledger begin:[entries valueForKey:@"key"] entries:entries at:74], @"batch backoff survives restart");
    NSCAssert(![ledger begin:@[one[@"key"]] entries:entries at:75], @"cannot issue just one key");
    NSDictionary *retry = [ledger begin:[entries valueForKey:@"key"] entries:entries at:76];
    NSCAssert([retry[@"keys"] count] == 2 && ![retry[@"keys"] containsObject:ordinary[@"key"]],
        @"retry entire unacknowledged group only");
    [ledger fail:retry[@"nonce"] reason:@"offline" at:77];
    NSArray *remaining = @[member(batch, @"72_3", 1)];
    NSCAssert(![ledger begin:[remaining valueForKey:@"key"] entries:remaining at:256],
        @"rotating keys must not clear group backoff");
    NSDictionary *latest = [ledger begin:[remaining valueForKey:@"key"] entries:remaining at:257];
    NSCAssert([latest[@"keys"] count] == 1, @"authoritative manifest can archive a member");
    CCWriteObject(ack, @{@"version":@1, @"nonce":latest[@"nonce"], @"received":@258, @"keys":latest[@"keys"]});
    [ledger checkAt:259];
    ledger = [[CCWakeLedger alloc] initWithFolder:folder];
    [ledger resetFailures];
    NSCAssert([[ledger batchStatus:batch][@"accepted"] boolValue] &&
        ![ledger begin:[entries valueForKey:@"key"] entries:entries at:900],
        @"an accepted group cannot relaunch after a stale manifest or manual reset");
}

static void testBatchHeartbeat(NSURL *folder) {
    NSString *batch = NSUUID.UUID.UUIDString.lowercaseString;
    NSArray *entries = @[member(batch, @"81", 2), member(batch, @"82", 2)];
    NSArray *keys = [entries valueForKey:@"key"];
    NSURL *busy = [folder URLByAppendingPathComponent:@"wake-busy.json"];
    NSURL *ack = [folder URLByAppendingPathComponent:@"wake-ack.json"];
    NSURL *lease = [folder URLByAppendingPathComponent:@"wake-state.json"];
    CCWakeLedger *ledger = [[CCWakeLedger alloc] initWithFolder:folder];
    NSDictionary *req = [ledger begin:keys entries:entries at:100];
    // Simulate a pre-generation private lease already in flight during an update.
    NSMutableDictionary *saved = [CCReadObject(lease) mutableCopy];
    NSMutableDictionary *old = [saved[@"pending"] mutableCopy];
    [old removeObjectForKey:@"batch_attempts"];
    saved[@"pending"] = old;
    CCWriteObject(lease, saved);
    CCWriteObject(busy, @{@"version":@1, @"nonce":req[@"nonce"], @"updated":@180.5});
    ledger = [[CCWakeLedger alloc] initWithFolder:folder];
    [ledger checkAt:190];
    NSCAssert(ledger.pending && !ledger.lastWake && ![ledger begin:keys entries:entries at:190],
        @"a fresh heartbeat keeps the lease but never accepts it");
    CCWriteObject(busy, @{@"version":@1, @"nonce":req[@"nonce"], @"updated":@220});
    [ledger checkAt:229];
    NSCAssert(ledger.pending, @"renewed lease");
    CCWriteObject(ack, @{@"version":@1, @"nonce":req[@"nonce"], @"received":@232, @"keys":keys});
    [ledger checkAt:233];
    NSCAssert(!ledger.pending && ledger.lastWake == 232, @"real ACK wins over a current heartbeat");
    NSMutableDictionary *one = [entries[0] mutableCopy], *two = [entries[1] mutableCopy];
    NSArray *reopened = @[one, two];
    for (NSInteger generation = 1; generation <= 5; generation++) {
        one[@"batch_attempt"] = two[@"batch_attempt"] = @(generation);
        NSInteger start = generation * 300;
        req = [ledger begin:keys entries:reopened at:start];
        NSCAssert(req && ![req[@"nonce"] isEqual:old[@"nonce"]], @"a new attempt gets a fresh nonce");
        NSString *nonce = generation == 1 ? old[@"nonce"] : req[@"nonce"];
        NSInteger age = generation == 2 ? 46 : generation == 3 ? -10 : 1;
        NSInteger check = start + (generation == 5 ? 1800 : 90);
        CCWriteObject(busy, @{@"version":@1, @"nonce":nonce, @"updated":@(check - age)});
        if (generation == 4) chmod(busy.fileSystemRepresentation, 0644);
        ledger = [[CCWakeLedger alloc] initWithFolder:folder];
        [ledger checkAt:check];
        NSCAssert(!ledger.pending && [[ledger batchStatus:batch][@"attempts"] integerValue] == 1 &&
            ![[ledger batchStatus:batch][@"accepted"] boolValue],
            @"wrong nonce, stale, future, public or overlong heartbeat cannot extend a lease");
        NSCAssert(![ledger begin:keys entries:entries at:check + 190], @"old generation cannot replay");
    }
    NSString *single = registration()[@"key"];
    req = [ledger begin:@[single] at:4000];
    CCWriteObject(busy, @{@"version":@1, @"nonce":req[@"nonce"], @"updated":@4085});
    [ledger checkAt:4090];
    NSCAssert(!ledger.pending && ![[ledger status:single][@"accepted"] boolValue],
        @"independent jobs keep the original 90-second timeout");
}

static void testBatchHandoff(NSURL *root) {
    NSURL *registry = [testDirectory(root, @"platform/environments") URLByAppendingPathComponent:@"registry.json"];
    CCWriteObject(registry, @{@"environments":@[@{@"id":@"nd2", @"enabled":@YES, @"transport":@"ssh"}]});
    FixtureMonitor *app = [FixtureMonitor new];
    app.root = root;
    app.folder = testDirectory(root, @"monitor-assistant");
    app.records = [NSMutableDictionary dictionary];
    app.requests = [NSMutableDictionary dictionary];
    app.targets = [CCMonitorHosts(root) mutableCopy];
    app.interval = 60;
    NSURL *info = [testDirectory(app.desktopApp, @"Contents") URLByAppendingPathComponent:@"Info.plist"];
    [@{@"CFBundleIdentifier":DesktopID, @"ChemCodeWakeProtocol":@1} writeToURL:info error:nil];
    NSURL *manifest = [app.folder URLByAppendingPathComponent:@"manifest.json"];
    NSURL *ack = [app.folder URLByAppendingPathComponent:@"wake-ack.json"];
    NSURL *preferences = [app.folder URLByAppendingPathComponent:@"preferences.json"];
    CCWriteObject(preferences, @{@"unknown_setting":@"retained"});
    [app updateTargets:app.targets paused:NO interval:60];
    NSCAssert([CCReadObject(preferences)[@"unknown_setting"] isEqual:@"retained"], @"preserve other settings");
    NSDictionary *ordinary = registration();
    NSString *batch = NSUUID.UUID.UUIDString.lowercaseString;
    NSMutableDictionary *one = member(batch, @"32", 3), *two = member(batch, @"33_7", 3);
    NSMutableDictionary *three = member(batch, @"34", 3);
    NSArray *entries = @[one, two, three];
    NSDictionary *success = resultFor(one, @"COMPLETED"), *failure = resultFor(two, @"FAILED");
    NSDictionary *cancelled = resultFor(three, @"CANCELLED");
    NSArray *all = @[success, failure, cancelled];
    NSDictionary *live = job(@"33_7", @"RUNNING", two[@"submitted"]);
    CCWriteObject(manifest, @{@"version":@1, @"updated":@(now()), @"entries":@[ordinary, one, two, three]});
    [app refresh:nil];
    NSCAssert([[app watchedIDs:@"nd2" alias:@"nd2" batches:YES] isEqual:@"32,33_7,34"], @"exact group IDs");
    [app observe:sample(@[live], all) host:@"nd2" alias:@"nd2"];
    [app finishSampling];
    NSCAssert(app.launches == 1 && [app.ledger.pending[@"keys"] isEqual:@[ordinary[@"key"]]],
        @"an unfinished group does not block the independent subscription");
    CCWriteObject(ack, @{@"version":@1, @"nonce":app.nonce, @"received":@(now()), @"keys":@[ordinary[@"key"]]});
    NSDictionary *list = @{@"version":@1, @"updated":@(now()), @"entries":entries};
    CCWriteObject(manifest, list);
    NSMutableDictionary *different = [failure mutableCopy];
    different[@"submitted"] = @"2026-12-27T09:10:00";
    for (NSDictionary *partial in @[
        sample(@[], @[success, failure]), sample(@[], @[cancelled]), sample(@[live], all),
        sample(@[], @[success, different, cancelled]), @{@"error":@"connection"},
        @{@"account":@"other", @"jobs":@[], @"recent":all}, sample(@[], @[])]) {
        [app observe:partial host:@"nd2" alias:@"nd2"];
        [app finishSampling];
        NSCAssert(app.launches == 1 && !app.ledger.pending && ![app.records[@"nd2"][@"confirmed"] count],
            @"no completion by disappearance, wrong identity, old snapshot, live job or cross-poll union");
    }
    two[@"report_after"] = @((long long)now() + 7200);
    CCWriteObject(manifest, list);
    [app observe:sample(@[], all) host:@"nd2" alias:@"nd2"];
    [app finishSampling];
    NSCAssert(app.launches == 1 && !app.ledger.pending, @"one delayed member holds all");
    two[@"report_after"] = @0;
    CCWriteObject(manifest, list);
    [app observe:sample(@[], all) host:@"nd2" alias:@"nd2"];
    [app finishSampling];
    NSCAssert(app.launches == 2 && [app.ledger.pending[@"keys"] count] == 3 &&
        [app.records[@"nd2"][@"confirmed"] count] == 3, @"one complete group despite failure and cancellation");
    captureFixture(app.folder);
    app.ledger = [[CCWakeLedger alloc] initWithFolder:app.folder];
    [app observe:sample(@[], all) host:@"nd2" alias:@"nd2"];
    [app finishSampling];
    NSCAssert(app.launches == 2 && app.ledger.pending, @"one outstanding lease after restart");
    CCWriteObject(ack, @{@"version":@1, @"nonce":app.nonce, @"received":@(now()),
        @"keys":[entries valueForKey:@"key"]});
    [app observe:sample(@[], all) host:@"nd2" alias:@"nd2"];
    [app finishSampling];
    NSCAssert(app.launches == 2 && !app.ledger.pending && ![app watchedIDs:@"nd2" alias:@"nd2" batches:YES].length,
        @"complete ACK suppresses subsequent lookups");
    for (NSMutableDictionary *entry in entries) entry[@"batch_attempt"] = @1;
    CCWriteObject(manifest, list);
    [app reloadEntries];
    NSCAssert([[app watchedIDs:@"nd2" alias:@"nd2" batches:YES] isEqual:@"32,33_7,34"],
        @"an explicit retry can use the same batch ID and job keys");
    [app observe:sample(@[], all) host:@"nd2" alias:@"nd2"];
    [app finishSampling];
    NSCAssert(app.launches == 3 && app.ledger.pending &&
        [app.records[@"nd2"][@"confirmed"][0][@"batch_attempt"] integerValue] == 1,
        @"new generation rechecks every job before waking");
    app.ledger = [[CCWakeLedger alloc] initWithFolder:app.folder];
    [app.ledger checkAt:now() + 3];
    NSCAssert(app.ledger.pending, @"an old nonce cannot acknowledge a new attempt");
    CCWriteObject(ack, @{@"version":@1, @"nonce":app.nonce, @"received":@(now()),
        @"keys":[entries valueForKey:@"key"]});
    [app observe:sample(@[], all) host:@"nd2" alias:@"nd2"];
    [app finishSampling];
    NSCAssert(app.launches == 3 && !app.ledger.pending && [[app.ledger batchStatus:batch][@"attempts"] integerValue] == 1,
        @"retry is accepted exactly once with a new budget");
    [app.timer invalidate];
    [app.ackTimer invalidate];
}

int main(void) {
    @autoreleasepool {
        umask(0077);
        [NSApplication.sharedApplication setActivationPolicy:NSApplicationActivationPolicyAccessory];
        testLedger();
        testIdentity();
        NSFileManager *files = NSFileManager.defaultManager;
        NSURL *root = [files.temporaryDirectory URLByAppendingPathComponent:NSUUID.UUID.UUIDString];
        @try {
            testMenu(root);
            testWakeLedger(testDirectory(root, @"ledger"));
            testWakeHandoff(testDirectory(root, @"handoff"));
            testBatchManifest(testDirectory(root, @"manifest"));
            testBatchLease(testDirectory(root, @"batch-lease"));
            testBatchHeartbeat(testDirectory(root, @"batch-heartbeat"));
            testBatchHandoff(testDirectory(root, @"batch"));
        }
        @finally { [files removeItemAtURL:root error:nil]; }
        puts("OK: queue ledger, host isolation, menu actions, login, fresh-only wake, ACK, restart, retry");
    }
    return 0;
}
