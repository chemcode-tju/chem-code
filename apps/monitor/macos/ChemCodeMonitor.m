#import <AppKit/AppKit.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
#import "MonitorState.h"

static NSString *const HelperID = @"org.chemcode.monitor";
static NSString *const DesktopID = @"org.chemcode.desktop";
static NSTimeInterval now(void) { return NSDate.date.timeIntervalSince1970; }

static NSString *timeText(NSNumber *timestamp) {
    if (!timestamp.doubleValue) return @"—";
    NSDate *date = [NSDate dateWithTimeIntervalSince1970:timestamp.doubleValue];
    NSDateFormatter *format = [NSDateFormatter new];
    format.dateFormat = [NSCalendar.currentCalendar isDateInToday:date] ? @"HH:mm:ss" : @"MM/dd HH:mm";
    return [format stringFromDate:date];
}

static NSURL *desktopWorkspace(void) {
    NSString *custom = [[[NSUserDefaults alloc] initWithSuiteName:DesktopID] stringForKey:@"WorkspaceLocation"];
    NSURL *base = [NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory
        inDomains:NSUserDomainMask].firstObject;
    NSURL *root = custom.length ? [NSURL fileURLWithPath:custom isDirectory:YES]
        : [base URLByAppendingPathComponent:@"Chem Code"];
    for (NSString *part in root.pathComponents) if ([part.lowercaseString isEqual:@"archive"]) return nil;
    NSURL *resolved = root.URLByResolvingSymlinksInPath;
    for (NSString *part in resolved.pathComponents) if ([part.lowercaseString isEqual:@"archive"]) return nil;
    return resolved;
}

static BOOL privateDirectory(NSURL *url) {
    struct stat info;
    return url && !lstat(url.fileSystemRepresentation, &info) && S_ISDIR(info.st_mode) &&
        info.st_uid == getuid() && !(info.st_mode & 0077);
}

@interface CCHostRows : NSView
@end
@implementation CCHostRows
- (BOOL)isFlipped { return YES; }
@end

@interface CCJobPage : NSMenu
@property(nonatomic, copy) NSArray *jobs;
@end
@implementation CCJobPage
@end

static NSTextField *label(NSString *text, NSRect frame, BOOL secondary) {
    NSTextField *field = [NSTextField labelWithString:text];
    field.font = [NSFont systemFontOfSize:secondary ? 13 : 14];
    field.textColor = secondary ? NSColor.secondaryLabelColor : NSColor.labelColor;
    field.lineBreakMode = NSLineBreakByTruncatingTail;
    field.frame = frame;
    field.toolTip = text;
    return field;
}

@interface CCMonitor : NSObject <NSApplicationDelegate, NSMenuDelegate>
@property(nonatomic, strong) NSURL *root;
@property(nonatomic, strong) NSURL *folder;
@property(nonatomic, strong) NSStatusItem *item;
@property(nonatomic, strong) NSPanel *overview;
@property(nonatomic, strong) NSTimer *timer;
@property(nonatomic, strong) NSTimer *ackTimer;
@property(nonatomic, strong) CCWakeLedger *ledger;
@property(nonatomic, strong) NSArray<NSDictionary *> *entries;
@property(nonatomic, strong) NSMutableDictionary<NSString *, NSArray *> *freshAccounting;
@property(nonatomic, copy) NSString *wakeIssue;
@property(nonatomic) BOOL wakeDisabled;
@property(nonatomic, strong) NSDictionary<NSString *, NSString *> *available;
@property(nonatomic, strong) NSMutableDictionary<NSString *, NSString *> *targets;
@property(nonatomic, strong) NSMutableDictionary<NSString *, NSDictionary *> *records;
@property(nonatomic, strong) NSMutableDictionary<NSString *, NSTask *> *requests;
@property(nonatomic, copy) NSString *problem;
@property(nonatomic) NSInteger interval;
@property(nonatomic) BOOL paused;
@property(nonatomic) BOOL stopping;
@property(nonatomic) int lease;
@end

@implementation CCMonitor
- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    self.lease = -1;
    self.root = desktopWorkspace();
    self.folder = [self.root URLByAppendingPathComponent:@"monitor-assistant"];
    if (!privateDirectory(self.root) ||
        ![NSFileManager.defaultManager createDirectoryAtURL:self.folder withIntermediateDirectories:YES
            attributes:@{NSFilePosixPermissions:@0700} error:nil] || !privateDirectory(self.folder)) {
        NSLog(@"Chem Code Monitor needs a private Chem Code workspace.");
        [NSApp terminate:nil];
        return;
    }
    NSURL *lock = [self.folder URLByAppendingPathComponent:@"worker.lock"];
    self.lease = open(lock.fileSystemRepresentation, O_RDWR|O_CREAT|O_CLOEXEC|O_NOFOLLOW, 0600);
    if (self.lease < 0 || flock(self.lease, LOCK_EX|LOCK_NB)) {
        [NSApp terminate:nil];
        return;
    }
    NSDictionary *prefs = CCReadObject([self.folder URLByAppendingPathComponent:@"preferences.json"]);
    self.targets = [NSMutableDictionary dictionary];
    if ([prefs[@"hosts"] isKindOfClass:NSDictionary.class]) {
        [prefs[@"hosts"] enumerateKeysAndObjectsUsingBlock:^(NSString *host, id alias, BOOL *stop) {
            if ([alias isKindOfClass:NSString.class]) self.targets[host] = alias;
        }];
    }
    self.paused = [prefs[@"paused"] isEqual:@YES];
    self.wakeDisabled = [prefs[@"wake_enabled"] isEqual:@NO];
    self.interval = [@[@60,@120,@300,@900] containsObject:prefs[@"interval"]] ? [prefs[@"interval"] integerValue] : 60;
    self.requests = [NSMutableDictionary dictionary];
    self.records = [NSMutableDictionary dictionary];
    self.available = CCMonitorHosts(self.root);
    id saved = CCReadObject([self.folder URLByAppendingPathComponent:@"snapshot.json"])[@"hosts"];
    for (NSString *host in self.targets) {
        NSDictionary *row = [saved isKindOfClass:NSDictionary.class] ? saved[host] : nil;
        if (CCValidRecord(row, self.targets[host])) {
            NSMutableDictionary *cached = [row mutableCopy];
            [cached removeObjectForKey:@"confirmed"];
            self.records[host] = cached;
        }
    }
    self.item = [NSStatusBar.systemStatusBar statusItemWithLength:NSSquareStatusItemLength];
    self.item.autosaveName = @"ChemCodeMonitor";
    self.item.button.accessibilityLabel = @"Chem Code 监控助手";
    self.item.button.imagePosition = NSImageOnly;
    NSMenu *menu = [[NSMenu alloc] initWithTitle:@"Chem Code 监控助手"];
    menu.delegate = self;
    menu.autoenablesItems = NO;
    self.item.menu = menu;
    [NSWorkspace.sharedWorkspace.notificationCenter addObserver:self selector:@selector(didWake:)
        name:NSWorkspaceDidWakeNotification object:nil];
    [self refresh:nil];
    // A login launch must stay unobtrusive. A launch from Finder should always
    // work, even when macOS has hidden the status item behind the camera housing.
    if (![NSProcessInfo.processInfo.environment[@"XPC_SERVICE_NAME"] isEqual:HelperID]) {
        [self showOverview:nil];
    }
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)visible {
    if (self.item) [self showOverview:nil];
    return NO;
}

- (void)didWake:(NSNotification *)notification {
    // Do not leave a laptop showing a pre-sleep snapshot for a full polling interval.
    for (NSTask *task in self.requests.allValues) if (task.running) [task terminate];
    [self.requests removeAllObjects];
    [self refresh:nil];
}

- (void)applicationWillTerminate:(NSNotification *)notification {
    if (!self.item) return;
    self.stopping = YES;
    [self.timer invalidate];
    [self.ackTimer invalidate];
    for (NSTask *task in self.requests.allValues) if (task.running) [task terminate];
    [self publish];
    [NSStatusBar.systemStatusBar removeStatusItem:self.item];
    close(self.lease);
}

- (BOOL)publish {
    NSString *wakeError = [self wakeError];
    NSString *wakeStatus = [self wakeSummary];
    NSDictionary *snapshot = @{@"version":@1, @"batch_protocol":@1,
        @"running":self.stopping ? @NO : @YES, @"pid":@(getpid()),
        @"updated":@(now()), @"interval":@(self.interval), @"paused":@(self.paused),
        @"wake_enabled":self.wakeDisabled ? @NO : @YES, @"last_wake":@(self.ledger.lastWake),
        @"wake_error":wakeError, @"wake_status":wakeStatus, @"wake_pending":@(self.entries.count),
        @"wake_waiting_ack":self.ledger.pending ? @YES : @NO,
        @"selected":[self.targets.allKeys sortedArrayUsingSelector:@selector(compare:)],
        @"hosts":self.records};
    BOOL saved = CCWriteObject([self.folder URLByAppendingPathComponent:@"snapshot.json"], snapshot);
    if (self.stopping) return saved;
    self.problem = saved ? nil : @"无法保存监控记录";
    NSMutableArray *text = [NSMutableArray arrayWithObject:@"Chem Code 监控助手"];
    BOOL warning = !saved || wakeError.length;
    if (self.paused) [text addObject:@"已暂停"];
    for (NSString *host in snapshot[@"selected"]) {
        NSDictionary *row = self.records[host];
        BOOL stale = CCStale(row, self.interval, now());
        if (row[@"error"] || (stale && !self.requests[host]) || (row[@"checked"] && ![row[@"accounting"] boolValue])) warning = YES;
        NSString *summary = stale ? (self.requests[host] ? @"正在更新…" : @"数据暂不可用") : CCCounts(row);
        [text addObject:[NSString stringWithFormat:@"%@  %@", host, summary]];
    }
    [text addObject:wakeStatus];
    if (wakeError.length) [text addObject:wakeError];
    self.item.button.toolTip = [text componentsJoinedByString:@"\n"];
    NSString *symbol = self.paused ? @"pause.circle" : warning ? @"exclamationmark.triangle" : @"waveform.path.ecg";
    NSImage *image = [NSImage imageWithSystemSymbolName:symbol accessibilityDescription:@"Chem Code 监控助手"];
    self.item.button.image = [image imageWithSymbolConfiguration:
        [NSImageSymbolConfiguration configurationWithPointSize:15 weight:NSFontWeightMedium]];
    if (self.overview.visible) [self updateOverview];
    return saved;
}

- (void)refresh:(id)sender {
    if (self.stopping) return;
    [self.timer invalidate];
    if (!self.ledger) self.ledger = [[CCWakeLedger alloc] initWithFolder:self.folder];
    [self.ledger checkAt:now()];
    [self watchAck];
    [self reloadEntries];
    self.freshAccounting = [NSMutableDictionary dictionary];
    self.available = CCMonitorHosts(self.root);
    for (NSString *host in self.targets) {
        if (![self.targets[host] isEqual:self.available[host]]) {
            [self.records removeObjectForKey:host];
        } else if (!self.paused && !self.requests[host]) {
            [self query:host];
        }
        if ((self.paused || self.wakeDisabled) && self.records[host][@"confirmed"]) {
            NSMutableDictionary *row = [self.records[host] mutableCopy];
            [row removeObjectForKey:@"confirmed"];
            self.records[host] = row;
        }
    }
    [self publish];
    // Use a one-shot timer so a slow or sleeping Mac never replays missed polls.
    self.timer = [NSTimer timerWithTimeInterval:self.interval repeats:NO block:^(NSTimer *timer) {
        [self refresh:nil];
    }];
    self.timer.tolerance = 2;
    [NSRunLoop.mainRunLoop addTimer:self.timer forMode:NSRunLoopCommonModes];
}

- (void)query:(NSString *)host {
    NSString *alias = self.available[host];
    NSTimeInterval last = [self.records[host][@"accounted"] doubleValue];
    NSInteger minutes = last ? MAX(30, MIN(10080, (NSInteger)((now()-last)/60) + 10)) : 1440;
    if ([self.records[host][@"unconfirmed"] count]) minutes = MAX(minutes, 1440);
    NSURL *script = [NSBundle.mainBundle URLForResource:@"queue_probe" withExtension:@"json"];
    NSData *resource = script ? [NSData dataWithContentsOfURL:script] : nil;
    NSDictionary *program = resource ? [NSJSONSerialization JSONObjectWithData:resource options:0 error:nil] : nil;
    if (![program isKindOfClass:NSDictionary.class] || ![program[@"command"] isKindOfClass:NSString.class] ||
        ![program[@"loader"] isKindOfClass:NSString.class] || ![program[@"script"] isKindOfClass:NSString.class]) {
        self.records[host] = CCObserved(self.records[host], alias, nil, now());
        return;
    }
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/ssh"];
    NSString *watched = [self watchedIDs:host alias:alias batches:NO];
    NSString *batch = [self watchedIDs:host alias:alias batches:YES];
    task.arguments = @[@"-T", @"-oBatchMode=yes", @"-oStrictHostKeyChecking=yes", @"-oConnectTimeout=8",
        @"-oForwardAgent=no", @"-oForwardX11=no", @"-oClearAllForwardings=yes", @"-oPermitLocalCommand=no",
        @"-oServerAliveInterval=10", @"-oServerAliveCountMax=2", @"--", alias, program[@"command"]];
    NSData *arguments = [NSJSONSerialization dataWithJSONObject:@{
        @"CHEM_LOOKBACK":@(minutes), @"CHEM_WATCH_IDS":watched, @"CHEM_BATCH_IDS":batch
    } options:0 error:nil];
    NSPipe *pipe = [NSPipe pipe];
    NSPipe *input = [NSPipe pipe];
    task.standardInput = input;
    task.standardOutput = pipe;
    task.standardError = NSFileHandle.fileHandleWithNullDevice;
    if (!arguments || ![task launchAndReturnError:nil]) {
        self.records[host] = CCObserved(self.records[host], alias, nil, now());
        return;
    }
    self.requests[host] = task;
    NSTimeInterval started = now();
    __block BOOL timeout = NO;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (task.running) {
            timeout = YES;
            [task terminate];
        }
    });
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        NSFileHandle *reader = pipe.fileHandleForReading, *writer = input.fileHandleForWriting;
        NSData *marker = [reader readDataUpToLength:1 error:nil];
        BOOL sentLoader = [marker isEqualToData:[NSData dataWithBytes:"L" length:1]];
        if (sentLoader) {
            NSData *loader = [[NSData alloc] initWithBase64EncodedString:program[@"loader"] options:0];
            marker = loader && [writer writeData:loader error:nil] ? [reader readDataUpToLength:1 error:nil] : nil;
        }
        BOOL hit = [marker isEqualToData:[NSData dataWithBytes:"H" length:1]];
        BOOL ready = hit;
        if ([marker isEqualToData:[NSData dataWithBytes:"M" length:1]]) {
            NSData *code = [[NSData alloc] initWithBase64EncodedString:program[@"script"] options:0];
            ready = code && [writer writeData:code error:nil];
        }
        ready = ready && [writer writeData:arguments error:nil];
        [writer closeAndReturnError:nil];
        NSData *body = [reader readDataToEndOfFileAndReturnError:nil];
        [task waitUntilExit];
        id parsed = ready && !task.terminationStatus && body.length && body.length <= 8 * 1024 * 1024
            ? [NSJSONSerialization JSONObjectWithData:body options:0 error:nil] : nil;
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.stopping || self.requests[host] != task) return;
            [self.requests removeObjectForKey:host];
            if (!self.paused && [self.targets[host] isEqual:alias] &&
                [CCMonitorHosts(self.root)[host] isEqual:alias]) {
                NSDictionary *sample = (timeout || now() - started > 55 || started > now() + 5) ? @{@"error":@"timeout"} :
                    [parsed isKindOfClass:NSDictionary.class] ? parsed : nil;
                [self observe:sample host:host alias:alias];
                if (sample && !sample[@"error"]) {
                    NSMutableDictionary *row = [self.records[host] mutableCopy];
                    row[@"cache_hit"] = @(hit && !sentLoader);
                    self.records[host] = row;
                }
            }
            if (self.requests.count) [self publish];
            else [self finishSampling];
        });
    });
}

- (void)reloadEntries {
    NSString *issue = nil;
    self.entries = CCWakeEntries(self.folder, now(), &issue);
    self.wakeIssue = issue;
}

- (NSString *)watchedIDs:(NSString *)host alias:(NSString *)alias batches:(BOOL)batches {
    if (self.wakeDisabled || self.paused || self.ledger.problem) return @"";
    NSMutableOrderedSet *ids = [NSMutableOrderedSet orderedSet];
    for (NSDictionary *entry in self.entries) {
        if ((entry[@"batch_id"] != nil) != batches ||
            ![entry[@"host"] isEqual:host] || ![entry[@"alias"] isEqual:alias] ||
            [entry[@"resume_at"] doubleValue] > now() || [entry[@"report_after"] doubleValue] > now() ||
            [[self.ledger statusForEntry:entry][@"accepted"] isEqual:@YES]) continue;
        [ids addObject:entry[@"job_id"]];
    }
    // The manifest parser only accepts Slurm IDs. Keep a second, narrow check
    // at the SSH command boundary; never send project labels or instructions.
    NSString *value = [ids.array componentsJoinedByString:@","];
    NSCharacterSet *invalid = [NSCharacterSet characterSetWithCharactersInString:@"0123456789+_,"].invertedSet;
    return [value rangeOfCharacterFromSet:invalid].location == NSNotFound ? value : @"";
}

- (void)observe:(NSDictionary *)sample host:(NSString *)host alias:(NSString *)alias {
    NSDictionary *row = CCObserved(self.records[host], alias, sample, now());
    self.records[host] = row;
    if (!row[@"error"] && [row[@"accounting"] boolValue]) self.freshAccounting[host] = sample[@"recent"];
    else [self.freshAccounting removeObjectForKey:host];
}

- (NSURL *)desktopApp {
    return [NSURL fileURLWithPath:@"/Applications/Chem Code.app"];
}

- (BOOL)desktopRunning {
    return [NSRunningApplication runningApplicationsWithBundleIdentifier:DesktopID].count > 0;
}

- (NSURL *)configuredWorkspace {
    return desktopWorkspace();
}

- (NSString *)launchIssue {
    if (![self.configuredWorkspace.path isEqual:self.root.path]) return @"工作区已切换，请重启监控助手";
    NSURL *url = [self.desktopApp URLByAppendingPathComponent:@"Contents/Info.plist"];
    NSDictionary *info = [NSDictionary dictionaryWithContentsOfURL:url error:nil];
    if (![info[@"CFBundleIdentifier"] isEqual:DesktopID]) return @"请将 Chem Code 安装到「应用程序」";
    if (![info[@"ChemCodeWakeProtocol"] isEqual:@1]) return @"请更新 Chem Code 以支持自动接续";
    return nil;
}

- (NSWorkspaceOpenConfiguration *)wakeConfiguration {
    NSWorkspaceOpenConfiguration *config = NSWorkspaceOpenConfiguration.configuration;
    config.activates = NO;
    config.promptsUserIfNeeded = NO;
    config.addsToRecentItems = NO;
    config.allowsRunningApplicationSubstitution = NO;
    config.environment = @{@"CHEM_CODE_MONITOR_WAKE":@"1"};
    return config;
}

- (void)launchDesktop:(NSString *)nonce {
    [NSWorkspace.sharedWorkspace openApplicationAtURL:self.desktopApp configuration:self.wakeConfiguration
        completionHandler:^(NSRunningApplication *app, NSError *error) {
            if (!error && app) return;
            dispatch_async(dispatch_get_main_queue(), ^{
                if (self.stopping) return;
                [self.ledger fail:nonce reason:@"无法在后台打开 Chem Code" at:now()];
                [self publish];
            });
        }];
}

- (void)watchAck {
    if (!self.ledger.pending || self.ackTimer.valid || self.ledger.problem) return;
    self.ackTimer = [NSTimer scheduledTimerWithTimeInterval:3 repeats:YES block:^(NSTimer *timer) {
        [self.ledger checkAt:now()];
        if (self.ledger.pending && !self.ledger.problem && !self.stopping) return;
        [timer invalidate];
        if (!self.stopping) {
            [self reloadEntries];
            [self publish];
        }
    }];
}

- (void)finishSampling {
    // Re-read both choices after the network round trip. A removed job or
    // changed SSH alias must not wake a project using a previous registration.
    [self reloadEntries];
    self.available = CCMonitorHosts(self.root);
    [self.ledger checkAt:now()];
    NSMutableArray *keys = [NSMutableArray array];
    for (NSString *host in self.records.allKeys) {
        NSMutableDictionary *record = [self.records[host] mutableCopy];
        [record removeObjectForKey:@"confirmed"];
        NSString *alias = self.targets[host];
        if (!self.paused && !self.wakeDisabled && [self.available[host] isEqual:alias] && self.freshAccounting[host]) {
            NSArray *facts = CCConfirmed(self.entries, host, alias, record, self.freshAccounting[host], now());
            record[@"confirmed"] = facts;
            for (NSDictionary *fact in facts) [keys addObject:fact[@"key"]];
        }
        self.records[host] = record;
    }
    [self.freshAccounting removeAllObjects];
    // The newly verified facts must be readable before the desktop gets the nonce.
    if (![self publish] || !keys.count || self.stopping || self.ledger.pending || [self desktopRunning]) return;
    NSString *issue = [self launchIssue];
    if (issue) {
        self.wakeIssue = issue;
        [self publish];
        return;
    }
    NSDictionary *request = [self.ledger begin:keys entries:self.entries at:now()];
    [self publish];
    if (!request) return;
    [self launchDesktop:request[@"nonce"]];
    [self watchAck];
}

- (NSString *)entryStatus:(NSDictionary *)entry {
    NSString *host = entry[@"host"];
    NSDictionary *status = [self.ledger statusForEntry:entry];
    NSDictionary *row = self.records[host];
    if ([status[@"accepted"] isEqual:@YES]) return @"桌面端已接收";
    if ([self.ledger.pending[@"keys"] containsObject:entry[@"key"]]) return @"等待桌面端确认";
    if (self.wakeDisabled) return @"自动接续已关闭";
    if (self.paused) return @"已暂停";
    if ([entry[@"resume_at"] doubleValue] > now()) return [@"暂缓至 " stringByAppendingString:timeText(entry[@"resume_at"])];
    if ([entry[@"report_after"] doubleValue] > now()) return [@"批次汇报时间 " stringByAppendingString:timeText(entry[@"report_after"])];
    if (!self.targets[host]) return @"未勾选服务器";
    if (![self.targets[host] isEqual:entry[@"alias"]] || ![self.available[host] isEqual:entry[@"alias"]]) {
        return @"服务器未启用或连接已更改";
    }
    if (CCStale(row, self.interval, now())) return [self statusForHost:host];
    if ([entry[@"user"] length] && ![row[@"account"] isEqual:entry[@"user"]]) return @"登录账号不符";
    if (![row[@"accounting"] boolValue]) return @"等待记账恢复";
    if ([row[@"lookupUnavailable"] boolValue]) return @"历史作业补查失败";
    if ([status[@"attempts"] integerValue] >= 3) return @"需手动重试";
    if (status) return @"等待再次核对";
    return entry[@"batch_id"] ? @"等待整批作业结束" : @"等待作业结束";
}

- (NSString *)wakeError {
    if (self.paused || self.wakeDisabled) return @"";
    if (self.ledger.problem || self.wakeIssue) return self.ledger.problem ?: self.wakeIssue;
    for (NSDictionary *entry in self.entries) {
        NSString *host = entry[@"host"];
        NSDictionary *status = [self.ledger statusForEntry:entry];
        if ([status[@"accepted"] isEqual:@YES] || [entry[@"resume_at"] doubleValue] > now() ||
            [entry[@"report_after"] doubleValue] > now()) continue;
        if (status && !self.ledger.pending) {
            return [status[@"message"] stringByAppendingString:[status[@"attempts"] integerValue] >= 3 ?
                @"，需手动重试" : @"，稍后重试"];
        }
        NSDictionary *row = self.records[host];
        if (![self.targets[host] isEqual:entry[@"alias"]] || ![self.available[host] isEqual:entry[@"alias"]] ||
            (row && (row[@"error"] || ![row[@"accounting"] boolValue] || [row[@"lookupUnavailable"] boolValue] ||
                ([entry[@"user"] length] && ![entry[@"user"] isEqual:row[@"account"]])))) {
            return [NSString stringWithFormat:@"%@ · %@", host, [self entryStatus:entry]];
        }
    }
    return @"";
}

- (NSString *)wakeSummary {
    if (self.ledger.pending) return @"等待桌面端确认";
    if (self.wakeDisabled) return @"自动接续已关闭";
    if (self.paused) return @"自动接续已暂停";
    if (!self.entries.count) return @"暂无待接续作业";
    return [NSString stringWithFormat:@"%lu 项已登记", (unsigned long)self.entries.count];
}

- (void)retryWake:(id)sender {
    if (self.wakeDisabled || self.paused || self.ledger.pending) return;
    [self.ledger resetFailures];
    [self refresh:nil];
}

- (void)toggleWake:(id)sender {
    self.wakeDisabled = !self.wakeDisabled;
    if (![self updateTargets:self.targets paused:self.paused interval:self.interval]) self.wakeDisabled = !self.wakeDisabled;
}

- (BOOL)updateTargets:(NSDictionary *)targets paused:(BOOL)paused interval:(NSInteger)interval {
    NSURL *file = [self.folder URLByAppendingPathComponent:@"preferences.json"];
    NSMutableDictionary *preferences = [CCReadObject(file) mutableCopy] ?: [NSMutableDictionary dictionary];
    [preferences addEntriesFromDictionary:@{@"hosts":targets, @"interval":@(interval), @"paused":@(paused),
        @"wake_enabled": self.wakeDisabled ? @NO : @YES}];
    if (!CCWriteObject(file, preferences)) {
        self.problem = @"无法保存监控设置";
        NSBeep();
        return NO;
    }
    for (NSString *host in self.targets) {
        BOOL removed = ![targets[host] isEqual:self.targets[host]];
        if (paused || removed) {
            NSTask *task = self.requests[host];
            if (task.running) [task terminate];
            [self.requests removeObjectForKey:host];
        }
        if (removed) [self.records removeObjectForKey:host];
    }
    self.targets = [targets mutableCopy];
    self.interval = interval;
    self.paused = paused;
    [self refresh:nil];
    return YES;
}

- (void)toggleHost:(NSMenuItem *)sender {
    NSString *host = sender.representedObject;
    NSMutableDictionary *targets = [self.targets mutableCopy];
    if (targets[host]) [targets removeObjectForKey:host];
    else {
        NSString *alias = CCMonitorHosts(self.root)[host];
        if (!alias || ![alias isEqual:self.available[host]]) { NSBeep(); return; }
        targets[host] = alias;
    }
    [self updateTargets:targets paused:self.paused interval:self.interval];
}

- (void)togglePause:(id)sender {
    [self updateTargets:self.targets paused:!self.paused interval:self.interval];
}

- (void)chooseInterval:(NSMenuItem *)sender {
    [self updateTargets:self.targets paused:self.paused interval:sender.tag];
}

- (NSURL *)loginFile {
    return [NSURL fileURLWithPath:[NSHomeDirectory() stringByAppendingPathComponent:
        @"Library/LaunchAgents/org.chemcode.monitor.plist"]];
}

- (void)toggleLogin:(id)sender {
    NSFileManager *files = NSFileManager.defaultManager;
    NSURL *plist = [self loginFile];
    NSURL *saved = [self.folder URLByAppendingPathComponent:@"login.plist.disabled"];
    BOOL enabled = [files fileExistsAtPath:plist.path];
    NSURL *source = enabled ? plist : saved;
    NSDictionary *config = [NSDictionary dictionaryWithContentsOfURL:source error:nil];
    if (![config[@"Label"] isEqual:HelperID] ||
        ![config[@"ProgramArguments"] isEqual:@[NSBundle.mainBundle.executablePath]] ||
        ![files moveItemAtURL:source toURL:enabled ? saved : plist error:nil]) {
        NSAlert *alert = [NSAlert new];
        alert.messageText = @"无法更改登录启动设置";
        alert.informativeText = @"请检查监控助手的安装位置和登录项。";
        [alert runModal];
    }
}

- (void)openDesktop:(id)sender {
    NSURL *app = [NSURL fileURLWithPath:@"/Applications/Chem Code.app"];
    if (![[NSBundle bundleWithURL:app].bundleIdentifier isEqual:DesktopID]) {
        app = [NSWorkspace.sharedWorkspace URLForApplicationWithBundleIdentifier:DesktopID];
    }
    if (!app) { NSBeep(); return; }
    [NSWorkspace.sharedWorkspace openApplicationAtURL:app configuration:NSWorkspaceOpenConfiguration.configuration
        completionHandler:^(NSRunningApplication *application, NSError *error) {
            if (error) dispatch_async(dispatch_get_main_queue(), ^{ NSBeep(); });
        }];
}

- (void)copyJob:(NSMenuItem *)sender {
    NSPasteboard *pasteboard = NSPasteboard.generalPasteboard;
    [pasteboard clearContents];
    [pasteboard setString:sender.representedObject forType:NSPasteboardTypeString];
}

- (void)quit:(id)sender {
    [NSApp terminate:nil];
}

- (NSMenuItem *)add:(NSString *)title to:(NSMenu *)menu action:(SEL)action {
    NSMenuItem *item = [menu addItemWithTitle:title action:action keyEquivalent:@""];
    item.target = self;
    item.enabled = action != NULL;
    return item;
}

- (NSMenu *)submenu:(NSString *)title inMenu:(NSMenu *)menu {
    NSMenuItem *item = [self add:title to:menu action:NULL];
    item.enabled = YES;
    item.submenu = [[NSMenu alloc] initWithTitle:title];
    item.submenu.autoenablesItems = NO;
    return item.submenu;
}

- (void)addRows:(NSArray *)jobs to:(NSMenu *)menu {
    for (NSDictionary *job in jobs) {
        NSString *state = CCJobLabel(job[@"state"]);
        NSString *name = CCDisplay(job[@"name"], 32);
        NSString *detail = [NSString stringWithFormat:@"#%@   %@   %@", CCDisplay(job[@"id"], 36), name, state];
        NSMenuItem *item = [self add:detail to:menu action:@selector(copyJob:)];
        item.representedObject = job[@"id"];
        NSMutableArray *lines = [NSMutableArray arrayWithObject:CCDisplay(job[@"name"], 140)];
        for (NSArray *pair in @[@[@"partition",@"分区"], @[@"elapsed",@"运行时间"], @[@"reason",@"原因"],
                                 @[@"submitted",@"提交"], @[@"ended",@"结束"], @[@"exitCode",@"退出码"]]) {
            NSString *value = CCDisplay(job[pair[0]], 96);
            if (value.length && ![value isEqual:@"None"]) [lines addObject:[NSString stringWithFormat:@"%@  %@", pair[1], value]];
        }
        [lines addObject:@"点按复制作业号"];
        item.toolTip = [lines componentsJoinedByString:@"\n"];
    }
}

- (void)addJobs:(NSArray *)jobs title:(NSString *)title menu:(NSMenu *)menu {
    if (!jobs.count) return;
    [menu addItem:NSMenuItem.separatorItem];
    [menu addItem:[NSMenuItem sectionHeaderWithTitle:
        [NSString stringWithFormat:@"%@  %lu", title, (unsigned long)jobs.count]]];
    NSUInteger direct = MIN(12, jobs.count);
    [self addRows:[jobs subarrayWithRange:NSMakeRange(0, direct)] to:menu];
    // Keep all array members reachable. Create the extra AppKit rows only when
    // a page opens, using the same snapshot even if a refresh has just finished.
    for (NSUInteger offset = direct; offset < jobs.count; offset += 24) {
        NSUInteger count = MIN(24, jobs.count - offset);
        NSString *name = [NSString stringWithFormat:@"%@  %lu–%lu", title, (unsigned long)offset + 1,
            (unsigned long)(offset + count)];
        NSMenuItem *item = [self add:name to:menu action:NULL];
        item.enabled = YES;
        CCJobPage *page = [[CCJobPage alloc] initWithTitle:name];
        page.jobs = [jobs subarrayWithRange:NSMakeRange(offset, count)];
        page.delegate = self;
        page.autoenablesItems = NO;
        item.submenu = page;
    }
}

- (NSString *)statusForHost:(NSString *)host {
    NSDictionary *row = self.records[host];
    BOOL enabled = [self.available[host] isEqual:self.targets[host]];
    BOOL stale = CCStale(row, self.interval, now());
    NSString *status = CCCounts(row);
    if (!enabled) status = @"服务器未启用或连接已更改";
    else if (self.paused) status = @"已暂停";
    else if (self.requests[host] && stale) status = @"正在更新…";
    else if (row[@"error"]) status = [row[@"error"] isEqual:@"queue"] ? @"队列读取失败" :
        [row[@"error"] isEqual:@"timeout"] ? @"查询超时" : @"连接失败";
    else if (stale) status = @"等待刷新";
    if (enabled && [row[@"unconfirmed"] count]) status = [status stringByAppendingFormat:
        @" · %lu 待确认", (unsigned long)[row[@"unconfirmed"] count]];
    return status;
}

- (void)fillDetail:(NSMenu *)detail host:(NSString *)host {
    NSDictionary *row = self.records[host];
    BOOL enabled = [self.available[host] isEqual:self.targets[host]];
    BOOL stale = CCStale(row, self.interval, now());
    if (enabled && row[@"checked"]) {
        NSString *updated = [NSString stringWithFormat:@"%@  ·  %@", stale || self.paused ? @"上次记录" : @"更新于",
            timeText(row[@"checked"])];
        [self add:updated to:detail action:NULL];
        if (stale || self.paused) [self add:CCCounts(row) to:detail action:NULL];
        if (![row[@"accounting"] boolValue]) [self add:@"记账暂不可用，结束状态待核对" to:detail action:NULL];
        [self addJobs:row[@"jobs"] title:stale || self.paused ? @"上次队列" : @"活跃作业" menu:detail];
        [self addJobs:row[@"unconfirmed"] title:@"已离开队列 · 最后状态待确认" menu:detail];
        [self addJobs:row[@"recent"] title:@"最近结束" menu:detail];
    } else {
        [self add:enabled ? @"尚无成功记录" : @"请在 Chem Code 检查服务器设置" to:detail action:NULL];
    }
}

- (void)showOverview:(id)sender {
    if (!self.overview) {
        self.overview = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 464, 160)
            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable
            backing:NSBackingStoreBuffered defer:NO];
        self.overview.title = @"Chem Code 监控助手";
        self.overview.releasedWhenClosed = NO;
        self.overview.hidesOnDeactivate = NO;
        self.overview.level = NSNormalWindowLevel;
        [self.overview center];
    }
    [self updateOverview];
    [NSApp activate];
    [self.overview makeKeyAndOrderFront:nil];
}

- (void)showJobs:(NSButton *)sender {
    NSMenu *menu = [[NSMenu alloc] initWithTitle:sender.identifier];
    menu.autoenablesItems = NO;
    [self fillDetail:menu host:sender.identifier];
    [menu popUpMenuPositioningItem:nil atLocation:NSMakePoint(0, NSHeight(sender.bounds)) inView:sender];
}

- (void)showControls:(NSButton *)sender {
    self.available = CCMonitorHosts(self.root);
    NSMenu *menu = [[NSMenu alloc] initWithTitle:@"监控设置"];
    menu.autoenablesItems = NO;
    [self addControls:menu];
    [menu popUpMenuPositioningItem:nil atLocation:NSMakePoint(0, NSHeight(sender.bounds)) inView:sender];
}

- (void)fillWakeDetails:(NSMenu *)menu {
    NSMenuItem *toggle = [self add:@"自动接续" to:menu action:@selector(toggleWake:)];
    toggle.state = self.wakeDisabled ? NSControlStateValueOff : NSControlStateValueOn;
    toggle.toolTip = @"仅在已登记作业结束时，请 Chem Code 在后台核对结果";
    [self add:[self wakeSummary] to:menu action:NULL];
    NSString *issue = [self wakeError];
    if (issue.length) [self add:issue to:menu action:NULL];
    if (self.ledger.lastWake) [self add:[@"上次接收  " stringByAppendingString:timeText(@(self.ledger.lastWake))]
        to:menu action:NULL];
    BOOL retry = NO;
    if (self.entries.count) {
        [menu addItem:NSMenuItem.separatorItem];
        [menu addItem:[NSMenuItem sectionHeaderWithTitle:@"已登记作业"]];
        for (NSDictionary *entry in self.entries) {
            NSDictionary *status = [self.ledger status:entry[@"key"]];
            if (status && ![status[@"accepted"] isEqual:@YES]) retry = YES;
            NSString *project = CCDisplay(entry[@"project"], 18);
            NSString *label = [NSString stringWithFormat:@"%@  %@  #%@  ·  %@", project,
                entry[@"host"], entry[@"job_id"], [self entryStatus:entry]];
            NSMenuItem *job = [self add:label to:menu action:@selector(copyJob:)];
            job.representedObject = entry[@"job_id"];
            NSString *policy = [entry[@"on_failure"] isEqual:@NO] ? @"失败时不唤醒" : @"成功或失败均核对";
            job.toolTip = [NSString stringWithFormat:@"%@\n%@\n点按复制作业号", CCDisplay(entry[@"project"], 140), policy];
        }
    }
    if (retry) {
        NSMenuItem *button = [self add:@"重新核对并重试" to:menu action:@selector(retryWake:)];
        button.enabled = !self.wakeDisabled && !self.paused && !self.ledger.pending && !self.requests.count;
    }
    if (self.ledger.history.count) {
        [menu addItem:NSMenuItem.separatorItem];
        NSMenu *history = [self submenu:@"接续记录" inMenu:menu];
        for (NSDictionary *item in self.ledger.history) {
            NSString *line = [NSString stringWithFormat:@"%@  ·  %@ 项  ·  %@", timeText(item[@"at"]),
                item[@"count"], CCDisplay(item[@"message"], 40)];
            [self add:line to:history action:NULL];
        }
    }
}

- (void)showWakeDetails:(NSButton *)sender {
    NSMenu *menu = [[NSMenu alloc] initWithTitle:@"主对话接续"];
    menu.autoenablesItems = NO;
    [self fillWakeDetails:menu];
    [menu popUpMenuPositioningItem:nil atLocation:NSMakePoint(0, NSHeight(sender.bounds)) inView:sender];
}

- (void)updateOverview {
    NSArray *hosts = [self.targets.allKeys sortedArrayUsingSelector:@selector(localizedStandardCompare:)];
    CGFloat rowHeight = 44, width = 464, height = rowHeight * MAX(1, hosts.count);
    CGFloat viewport = MIN(height, 6 * rowHeight);
    [self.overview setContentSize:NSMakeSize(width, viewport + 112)];
    NSView *root = self.overview.contentView;
    CGFloat previousOffset = 0;
    for (NSView *child in root.subviews.copy) {
        if ([child isKindOfClass:NSScrollView.class]) previousOffset = [(NSScrollView *)child contentView].bounds.origin.y;
        [child removeFromSuperview];
    }
    NSScrollView *scroll = [[NSScrollView alloc] initWithFrame:NSMakeRect(0, 102, width, viewport)];
    scroll.drawsBackground = NO;
    scroll.hasVerticalScroller = height > viewport;
    scroll.autohidesScrollers = YES;
    NSView *rows = [[CCHostRows alloc] initWithFrame:NSMakeRect(0, 0, width, height)];
    scroll.documentView = rows;
    [root addSubview:scroll];
    if (!hosts.count) [rows addSubview:label(@"请在「监控设置」中选择服务器", NSMakeRect(20, 12, 420, 22), NO)];
    NSUInteger index = 0;
    for (NSString *host in hosts) {
        CGFloat y = index++ * rowHeight;
        NSButton *node = [NSButton buttonWithTitle:host target:self action:@selector(showJobs:)];
        node.identifier = host;
        node.image = [NSImage imageWithSystemSymbolName:@"chevron.down" accessibilityDescription:@"查看作业"];
        node.imagePosition = NSImageTrailing;
        node.frame = NSMakeRect(14, y + 6, 94, 32);
        node.font = [NSFont systemFontOfSize:14 weight:NSFontWeightMedium];
        node.lineBreakMode = NSLineBreakByTruncatingTail;
        node.toolTip = [host stringByAppendingString:@" · 查看作业"];
        [rows addSubview:node];
        [rows addSubview:label([self statusForHost:host], NSMakeRect(122, y + 12, 224, 22), NO)];
        NSNumber *checked = self.records[host][@"checked"];
        NSTextField *time = label(timeText(checked), NSMakeRect(348, y + 13, 96, 20), YES);
        time.alignment = NSTextAlignmentRight;
        time.toolTip = @"上次成功读取";
        [rows addSubview:time];
    }
    [rows scrollPoint:NSMakePoint(0, MIN(previousOffset, height - viewport))];
    NSButton *wake = [NSButton buttonWithTitle:@"主对话接续" target:self action:@selector(showWakeDetails:)];
    wake.image = [NSImage imageWithSystemSymbolName:@"chevron.down" accessibilityDescription:@"接续详情"];
    wake.imagePosition = NSImageTrailing;
    wake.frame = NSMakeRect(14, 64, 128, 32);
    [root addSubview:wake];
    NSString *summary = [self wakeError];
    if (!summary.length) {
        summary = [self wakeSummary];
        if (self.ledger.lastWake) summary = [summary stringByAppendingFormat:@" · 上次接收 %@", timeText(@(self.ledger.lastWake))];
    }
    [root addSubview:label(summary, NSMakeRect(152, 68, 294, 22), NO)];
    NSBox *rule = [[NSBox alloc] initWithFrame:NSMakeRect(20, 54, width - 40, 1)];
    rule.boxType = NSBoxSeparator;
    [root addSubview:rule];
    NSString *note = self.paused ? @"已暂停" : self.requests.count ? @"正在刷新…" :
        [NSString stringWithFormat:@"每 %ld 分钟刷新", (long)(self.interval / 60)];
    [root addSubview:label(self.problem ?: note, NSMakeRect(20, 16, 172, 22), YES)];
    NSButton *settings = [NSButton buttonWithTitle:@"监控设置" target:self action:@selector(showControls:)];
    settings.frame = NSMakeRect(188, 10, 106, 34);
    [root addSubview:settings];
    NSButton *open = [NSButton buttonWithTitle:@"打开 Chem Code" target:self action:@selector(openDesktop:)];
    open.frame = NSMakeRect(300, 10, 150, 34);
    [root addSubview:open];
}

- (void)menuNeedsUpdate:(NSMenu *)menu {
    [menu removeAllItems];
    if ([menu isKindOfClass:CCJobPage.class]) {
        [self addRows:((CCJobPage *)menu).jobs to:menu];
        return;
    }
    self.available = CCMonitorHosts(self.root);
    NSArray *hosts = [self.targets.allKeys sortedArrayUsingSelector:@selector(localizedStandardCompare:)];
    [menu addItem:[NSMenuItem sectionHeaderWithTitle:@"Chem Code  ·  作业监控"]];
    if (self.problem) [self add:self.problem to:menu action:NULL];
    if (!hosts.count) [self add:@"请在「监控服务器」中选择节点" to:menu action:NULL];
    for (NSString *host in hosts) {
        NSString *title = [NSString stringWithFormat:@"%@     %@", host, [self statusForHost:host]];
        [self fillDetail:[self submenu:title inMenu:menu] host:host];
    }
    [menu addItem:NSMenuItem.separatorItem];
    [self add:@"监控概览…" to:menu action:@selector(showOverview:)];
    [self add:@"打开 Chem Code" to:menu action:@selector(openDesktop:)];
    [self addControls:menu];
}

- (void)addControls:(NSMenu *)menu {
    NSArray *hosts = self.targets.allKeys;
    [self fillWakeDetails:[self submenu:@"主对话接续" inMenu:menu]];
    NSMenuItem *refresh = [self add:self.requests.count ? @"正在刷新…" : @"立即刷新" to:menu action:@selector(refresh:)];
    refresh.enabled = !self.requests.count && !self.paused && hosts.count;
    [self add:self.paused ? @"继续监控" : @"暂停监控" to:menu action:@selector(togglePause:)];
    NSMenu *nodes = [self submenu:@"监控服务器" inMenu:menu];
    NSMutableSet *choices = [NSMutableSet setWithArray:self.available.allKeys];
    [choices addObjectsFromArray:hosts];
    if (!choices.count) [self add:@"请先在 Chem Code 启用 SSH 服务器" to:nodes action:NULL];
    for (NSString *host in [choices.allObjects sortedArrayUsingSelector:@selector(localizedStandardCompare:)]) {
        NSMenuItem *choice = [self add:host to:nodes action:@selector(toggleHost:)];
        choice.state = self.targets[host] ? NSControlStateValueOn : NSControlStateValueOff;
        choice.representedObject = host;
    }
    NSMenu *intervals = [self submenu:@"刷新间隔" inMenu:menu];
    for (NSNumber *minutes in @[@1,@2,@5,@15]) {
        NSMenuItem *choice = [self add:[NSString stringWithFormat:@"%@ 分钟", minutes]
            to:intervals action:@selector(chooseInterval:)];
        choice.tag = minutes.integerValue * 60;
        choice.state = self.interval == choice.tag ? NSControlStateValueOn : NSControlStateValueOff;
    }
    NSMenuItem *login = [self add:@"登录时启动" to:menu action:@selector(toggleLogin:)];
    login.state = [NSFileManager.defaultManager fileExistsAtPath:self.loginFile.path]
        ? NSControlStateValueOn : NSControlStateValueOff;
    [menu addItem:NSMenuItem.separatorItem];
    [self add:@"退出监控助手" to:menu action:@selector(quit:)];
}
@end

int main(void) {
    @autoreleasepool {
        umask(0077);
        NSApplication *application = NSApplication.sharedApplication;
        __attribute__((objc_precise_lifetime)) CCMonitor *delegate = [CCMonitor new];
        application.delegate = delegate;
        [application run];
        application.delegate = nil;
    }
    return 0;
}
