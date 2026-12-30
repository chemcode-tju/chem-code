#import "MonitorState.h"
#include <sys/stat.h>
#include <limits.h>
#include <fcntl.h>
#include <unistd.h>

NSDictionary *CCReadObject(NSURL *url) {
    NSNumber *regular = nil, *size = nil, *link = nil;
    if (![url getResourceValue:&regular forKey:NSURLIsRegularFileKey error:nil] || !regular.boolValue ||
        ![url getResourceValue:&link forKey:NSURLIsSymbolicLinkKey error:nil] || link.boolValue ||
        ![url getResourceValue:&size forKey:NSURLFileSizeKey error:nil] || size.longLongValue > 16 * 1024 * 1024) return nil;
    NSData *data = [NSData dataWithContentsOfURL:url];
    id result = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    return [result isKindOfClass:NSDictionary.class] ? result : nil;
}

BOOL CCWriteObject(NSURL *url, NSDictionary *value) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
    return data && [data writeToURL:url options:NSDataWritingAtomic error:nil];
}

static BOOL matches(NSString *value, NSString *pattern) {
    return [value isKindOfClass:NSString.class] && value.length &&
        [value rangeOfString:pattern options:NSRegularExpressionSearch].length == value.length;
}

NSDictionary<NSString *, NSString *> *CCMonitorHosts(NSURL *workspace) {
    // Only explicit OpenSSH nodes. Never silently fall back to an alias for
    // a removed node, a managed profile, local execution or an HTTP runner.
    NSURL *platform = [workspace URLByAppendingPathComponent:@"platform"];
    id rows = CCReadObject([platform URLByAppendingPathComponent:@"environments/registry.json"])[@"environments"];
    if (![rows isKindOfClass:NSArray.class]) return @{};
    NSMutableSet *managed = [NSMutableSet set];
    NSURL *connections = [platform URLByAppendingPathComponent:@"ssh/connections"];
    for (NSURL *file in [NSFileManager.defaultManager contentsOfDirectoryAtURL:connections
              includingPropertiesForKeys:nil options:NSDirectoryEnumerationSkipsHiddenFiles error:nil]) {
        if (![file.pathExtension isEqual:@"json"]) continue;
        NSString *alias = CCReadObject(file)[@"shell_alias"];
        if (alias) [managed addObject:alias];
    }
    NSString *pattern = @"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$";
    NSMutableDictionary *hosts = [NSMutableDictionary dictionary];
    for (NSDictionary *row in rows) {
        if (![row isKindOfClass:NSDictionary.class] || ![row[@"transport"] isEqual:@"ssh"] ||
            ![row[@"enabled"] isEqual:@YES] || [row[@"removed"] isEqual:@YES]) continue;
        NSString *host = row[@"id"], *alias = row[@"ssh_alias"];
        if (!alias || [alias isEqual:NSNull.null]) alias = host;
        if (matches(host, pattern) && matches(alias, pattern) && ![managed containsObject:alias]) {
            hosts[host] = alias;
        }
    }
    return hosts;
}

NSString *CCDisplay(NSString *value, NSUInteger maximum) {
    if (![value isKindOfClass:NSString.class]) return @"";
    NSString *clean = [value stringByReplacingOccurrencesOfString:@"[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]+"
        withString:@" " options:NSRegularExpressionSearch range:NSMakeRange(0, value.length)];
    if (clean.length <= maximum) return clean;
    NSRange range = [clean rangeOfComposedCharacterSequencesForRange:NSMakeRange(0, maximum)];
    return [[clean substringWithRange:range] stringByAppendingString:@"…"];
}

NSString *CCJobLabel(NSString *state) {
    static NSDictionary *labels;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        labels = @{@"RUNNING":@"运行中", @"PENDING":@"排队中", @"COMPLETING":@"收尾中",
            @"CONFIGURING":@"配置中", @"SUSPENDED":@"已挂起", @"REQUEUED":@"重新排队",
            @"COMPLETED":@"已结束", @"CANCELLED":@"已取消", @"FAILED":@"失败",
            @"TIMEOUT":@"超时", @"OUT_OF_MEMORY":@"内存不足", @"NODE_FAIL":@"节点故障",
            @"PREEMPTED":@"已抢占", @"BOOT_FAIL":@"启动失败", @"REVOKED":@"已撤销",
            @"DEADLINE":@"已过截止时间"};
    });
    return labels[state] ?: CCDisplay(state, 28);
}

static NSString *jobKey(NSDictionary *job) {
    return [NSString stringWithFormat:@"%@/%@", job[@"id"], job[@"submitted"]];
}

static BOOL validJobs(id rows, BOOL finished) {
    if (![rows isKindOfClass:NSArray.class]) return NO;
    for (NSDictionary *row in rows) {
        if (![row isKindOfClass:NSDictionary.class] ||
            !matches(row[@"id"], @"^[0-9]{1,32}([_+][0-9]{1,32})?$") ||
            !matches(row[@"state"], @"^[A-Z_]{1,40}$") ||
            !matches(row[@"submitted"], @"^[0-9:T-]{10,30}$") ||
            (finished && (!matches(row[@"ended"], @"^[0-9:T-]{10,30}$") ||
              ![@[@"COMPLETED", @"CANCELLED", @"FAILED", @"TIMEOUT", @"OUT_OF_MEMORY",
                  @"NODE_FAIL", @"BOOT_FAIL", @"DEADLINE", @"PREEMPTED", @"REVOKED"]
                containsObject:row[@"state"]]))) return NO;
        for (id key in row) if (![row[key] isKindOfClass:NSString.class]) return NO;
    }
    return YES;
}

BOOL CCValidRecord(id record, NSString *alias) {
    if (![record isKindOfClass:NSDictionary.class] || ![record[@"alias"] isEqual:alias] ||
        ![record[@"account"] isKindOfClass:NSString.class] || ![record[@"account"] length] ||
        !validJobs(record[@"jobs"], NO) || !validJobs(record[@"recent"], YES) ||
        !validJobs(record[@"unconfirmed"], NO)) return NO;
    for (NSString *key in @[@"accounted", @"accounting", @"running", @"pending", @"checked", @"attempt"]) {
        if (![record[key] isKindOfClass:NSNumber.class]) return NO;
    }
    return [record[@"running"] unsignedIntegerValue] + [record[@"pending"] unsignedIntegerValue]
        <= [record[@"jobs"] count];
}

NSDictionary *CCObserved(NSDictionary *previous, NSString *alias, NSDictionary *sample, NSTimeInterval now) {
    if (![previous[@"alias"] isEqual:alias]) previous = nil;
    NSString *account = sample[@"account"];
    if (![account isKindOfClass:NSString.class] || !account.length || !validJobs(sample[@"jobs"], NO)) {
        NSMutableDictionary *failed = [previous mutableCopy] ?: [NSMutableDictionary dictionary];
        [failed removeObjectForKey:@"confirmed"];
        failed[@"alias"] = alias;
        failed[@"attempt"] = @(now);
        failed[@"error"] = [sample[@"error"] isEqual:@"queue"] ? @"queue" :
            [sample[@"error"] isEqual:@"timeout"] ? @"timeout" : @"connection";
        return failed;
    }
    if (![previous[@"account"] isEqual:account]) previous = nil;
    NSArray *recent = validJobs(sample[@"recent"], YES) ? sample[@"recent"] : nil;
    NSMutableDictionary *ended = [NSMutableDictionary dictionary], *missing = [NSMutableDictionary dictionary];
    for (NSDictionary *job in previous[@"recent"]) ended[jobKey(job)] = job;
    for (NSDictionary *job in previous[@"unconfirmed"]) missing[jobKey(job)] = job;
    for (NSDictionary *job in previous[@"jobs"]) missing[jobKey(job)] = job;
    for (NSDictionary *job in recent) ended[jobKey(job)] = job;
    [missing removeObjectsForKeys:ended.allKeys];
    NSUInteger running = 0, queued = 0;
    for (NSDictionary *job in sample[@"jobs"]) {
        // A requeued allocation can also appear in accounting. Live status wins.
        [ended removeObjectForKey:jobKey(job)];
        [missing removeObjectForKey:jobKey(job)];
        if ([job[@"state"] isEqual:@"RUNNING"]) running++;
        else if ([job[@"state"] isEqual:@"PENDING"]) queued++;
    }
    NSArray *history = [ended.allValues sortedArrayUsingDescriptors:@[
        [NSSortDescriptor sortDescriptorWithKey:@"ended" ascending:NO],
        [NSSortDescriptor sortDescriptorWithKey:@"id" ascending:NO]]];
    NSArray *unconfirmed = [missing.allValues sortedArrayUsingDescriptors:@[
        [NSSortDescriptor sortDescriptorWithKey:@"submitted" ascending:NO]]];
    return @{@"alias":alias, @"account":account, @"checked":@(now), @"attempt":@(now),
        @"running":@(running), @"pending":@(queued), @"jobs":sample[@"jobs"],
        @"accounting":recent ? @YES : @NO,
        @"lookupUnavailable": [sample[@"lookupUnavailable"] isEqual:@YES] ? @YES : @NO,
        @"accounted":recent ? @(now) : (previous[@"accounted"] ?: @0),
        @"recent":[history subarrayWithRange:NSMakeRange(0, MIN(history.count, 200))],
        @"unconfirmed":[unconfirmed subarrayWithRange:NSMakeRange(0, MIN(unconfirmed.count, 200))]};
}

BOOL CCStale(NSDictionary *record, NSInteger interval, NSTimeInterval now) {
    NSTimeInterval age = now - [record[@"checked"] doubleValue];
    return !record[@"checked"] || record[@"error"] || age < -5 || age > interval + 55;
}

NSString *CCCounts(NSDictionary *record) {
    if (!record[@"checked"]) return @"尚未读取";
    NSInteger running = [record[@"running"] integerValue], pending = [record[@"pending"] integerValue];
    NSInteger other = [record[@"jobs"] count] - running - pending;
    NSString *text = [NSString stringWithFormat:@"%ld 运行 · %ld 排队", (long)running, (long)pending];
    return other ? [text stringByAppendingFormat:@" · %ld 其他", (long)other] : text;
}

#pragma mark - Private handoff protocol

static NSDictionary *privateObject(NSURL *url) {
    // Open first so a swapped symlink or a FIFO cannot redirect or stall a wake.
    int fd = open(url.fileSystemRepresentation, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    if (fd < 0) return nil;
    struct stat info;
    if (fstat(fd, &info) || !S_ISREG(info.st_mode) || info.st_uid != getuid() ||
        info.st_nlink != 1 || (info.st_mode & 0077) || info.st_size > 4 * 1024 * 1024) {
        close(fd);
        return nil;
    }
    NSFileHandle *input = [[NSFileHandle alloc] initWithFileDescriptor:fd closeOnDealloc:YES];
    NSData *data = [input readDataUpToLength:(NSUInteger)info.st_size error:nil];
    [input closeFile];
    id object = data.length ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    if (![object isKindOfClass:NSDictionary.class] || ![object[@"version"] isEqual:@1]) return nil;
    return object;
}

static BOOL uuidString(id value) {
    return [value isKindOfClass:NSString.class] && [[NSUUID alloc] initWithUUIDString:value] != nil;
}

static BOOL wholeNumber(id value, long long minimum, long long maximum) {
    if (![value isKindOfClass:NSNumber.class] ||
        CFGetTypeID((__bridge CFTypeRef)value) == CFBooleanGetTypeID() ||
        CFNumberIsFloatType((__bridge CFNumberRef)value)) return NO;
    return [value longLongValue] >= minimum && [value longLongValue] <= maximum;
}

static BOOL validEntry(id item) {
    if (![item isKindOfClass:NSDictionary.class] || !uuidString(item[@"key"])) return NO;
    for (NSString *key in @[@"host", @"alias"]) {
        if (!matches(item[key], @"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")) return NO;
    }
    for (NSString *key in @[@"user", @"name", @"submitted", @"project"]) {
        if (item[key] && ![item[key] isKindOfClass:NSString.class]) return NO;
    }
    if (!matches(item[@"job_id"], @"^[0-9]{1,32}([_+][0-9]{1,32})?$") ||
        (item[@"resume_at"] && ![item[@"resume_at"] isKindOfClass:NSNumber.class]) ||
        (item[@"on_failure"] && ![@[@YES, @NO] containsObject:item[@"on_failure"]])) return NO;
    if ([item[@"source"] isEqual:@"batch"] || item[@"batch_id"] || item[@"batch_size"] ||
        item[@"batch_attempt"] || item[@"report_after"]) {
        if (![item[@"source"] isEqual:@"batch"] || !uuidString(item[@"batch_id"]) ||
            !wholeNumber(item[@"batch_size"], 1, 4096) || [item[@"name"] length] || ![item[@"submitted"] length] ||
            !wholeNumber(item[@"batch_attempt"] ?: @0, 0, LLONG_MAX) ||
            !wholeNumber(item[@"report_after"] ?: @0, 0, 253402300799LL) ||
            !wholeNumber(item[@"resume_at"] ?: @0, 0, 253402300799LL)) return NO;
    }
    if ([item[@"submitted"] length]) {
        return [item[@"user"] length] &&
            matches(item[@"submitted"], @"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}$");
    }
    NSString *name = item[@"name"];
    return ![item[@"source"] isEqual:@"follow"] && [name hasPrefix:@"chem-"] &&
        uuidString([name substringFromIndex:5]);
}

NSArray<NSDictionary *> *CCWakeEntries(NSURL *folder, NSTimeInterval now, NSString **error) {
    NSURL *url = [folder URLByAppendingPathComponent:@"manifest.json"];
    if (![NSFileManager.defaultManager fileExistsAtPath:url.path]) return @[];
    NSDictionary *manifest = privateObject(url);
    NSArray *entries = manifest[@"entries"];
    if (![entries isKindOfClass:NSArray.class] || entries.count > 4096 ||
        ![manifest[@"updated"] isKindOfClass:NSNumber.class] || [manifest[@"updated"] doubleValue] <= 0 ||
        [manifest[@"updated"] doubleValue] > now + 60) {
        if (error) *error = @"接续清单不可用，请打开 Chem Code 更新";
        return @[];
    }
    NSMutableDictionary *unique = [NSMutableDictionary dictionary];
    NSMutableSet *conflicts = [NSMutableSet set];
    NSMutableSet *invalidBatches = [NSMutableSet set];
    for (NSDictionary *entry in entries) {
        if (!validEntry(entry)) {
            if ([entry isKindOfClass:NSDictionary.class] && uuidString(entry[@"batch_id"])) {
                [invalidBatches addObject:[entry[@"batch_id"] lowercaseString]];
            }
            if (error) *error = @"部分作业缺少准确身份，未启用接续";
            continue;
        }
        NSString *key = [entry[@"key"] lowercaseString];
        if (unique[key]) {
            [conflicts addObject:key];
            for (NSDictionary *conflict in @[unique[key], entry]) {
                if (conflict[@"batch_id"]) [invalidBatches addObject:[conflict[@"batch_id"] lowercaseString]];
            }
        }
        unique[key] = entry;
    }
    if (conflicts.count) {
        if (error) *error = @"接续记录重复，已跳过冲突项";
        [unique removeObjectsForKeys:conflicts.allObjects];
    }
    // A partially invalid group must never turn into a smaller, apparently complete
    // group. The desktop alone can shrink the manifest after archiving members.
    NSMutableDictionary *first = [NSMutableDictionary dictionary], *members = [NSMutableDictionary dictionary];
    for (NSDictionary *entry in unique.allValues) {
        NSString *batch = [entry[@"batch_id"] lowercaseString];
        if (!batch) continue;
        if (!first[batch]) {
            first[batch] = entry;
            members[batch] = [NSMutableSet set];
        }
        for (NSString *field in @[@"host", @"alias", @"user", @"batch_size"]) {
            if (![entry[field] isEqual:first[batch][field]]) [invalidBatches addObject:batch];
        }
        if ([(entry[@"batch_attempt"] ?: @0) longLongValue] != [first[batch][@"batch_attempt"] longLongValue]) {
            [invalidBatches addObject:batch];
        }
        if ([members[batch] containsObject:entry[@"job_id"]]) [invalidBatches addObject:batch];
        [members[batch] addObject:entry[@"job_id"]];
    }
    for (NSString *batch in first) {
        if ([members[batch] count] != [first[batch][@"batch_size"] unsignedIntegerValue]) {
            [invalidBatches addObject:batch];
        }
    }
    if (invalidBatches.count) {
        if (error) *error = @"批次成员不完整或身份不一致，等待桌面端更新";
        for (NSString *key in unique.allKeys) {
            NSString *batch = [unique[key][@"batch_id"] lowercaseString];
            if (batch && [invalidBatches containsObject:batch]) [unique removeObjectForKey:key];
        }
    }
    return [unique.allValues sortedArrayUsingDescriptors:@[
        [NSSortDescriptor sortDescriptorWithKey:@"host" ascending:YES],
        [NSSortDescriptor sortDescriptorWithKey:@"job_id" ascending:YES]]];
}

static BOOL belongsTo(NSDictionary *entry, NSDictionary *job) {
    NSString *jobID = entry[@"job_id"];
    if ([job[@"id"] isEqual:jobID]) return YES;
    // Chem Code owns the full submitted array. An adopted task only owns
    // its exact array element, never the parent or a sibling.
    return ![entry[@"submitted"] length] && [job[@"id"] hasPrefix:[jobID stringByAppendingString:@"_"]];
}

NSArray<NSDictionary *> *CCConfirmed(NSArray *entries, NSString *host, NSString *alias, NSDictionary *row,
                                     NSArray *currentAccounting, NSTimeInterval now) {
    if (!entries.count || ![row[@"alias"] isEqual:alias] || ![row[@"accounting"] isEqual:@YES] ||
        CCStale(row, 0, now) || !validJobs(currentAccounting, YES)) return @[];
    NSMutableArray *ready = [NSMutableArray array];
    NSMutableDictionary *batches = [NSMutableDictionary dictionary];
    for (NSDictionary *item in entries) {
        NSString *batch = [item[@"batch_id"] lowercaseString];
        if (![item[@"host"] isEqual:host] || ![item[@"alias"] isEqual:alias] ||
            [item[@"resume_at"] doubleValue] > now || [item[@"report_after"] doubleValue] > now ||
            ([item[@"user"] length] && ![item[@"user"] isEqual:row[@"account"]])) continue;
        BOOL active = NO;
        for (NSDictionary *job in row[@"jobs"]) {
            if (belongsTo(item, job)) { active = YES; break; }
        }
        if (active) continue;
        NSDictionary *match = nil;
        BOOL failed = NO;
        for (NSDictionary *job in currentAccounting) {
            if (!belongsTo(item, job) ||
                ([item[@"submitted"] length] && ![item[@"submitted"] isEqual:job[@"submitted"]]) ||
                (![item[@"submitted"] length] && ![item[@"name"] isEqual:job[@"name"]])) continue;
            match = job;
            NSString *code = job[@"exitCode"];
            if (![job[@"state"] isEqual:@"COMPLETED"] ||
                (matches(code, @"^[0-9]+:[0-9]+$") && ![code isEqual:@"0:0"])) {
                failed = YES;
                break;
            }
        }
        if (!match || (!batch && failed && [item[@"on_failure"] isEqual:@NO])) continue;
        NSMutableDictionary *fact = [match mutableCopy];
        fact[@"key"] = item[@"key"];
        if (!batch) {
            [ready addObject:fact];
            continue;
        }
        if (!matches(fact[@"exitCode"], @"^[0-9]+:[0-9]+$")) continue;
        fact[@"batch_id"] = batch;
        fact[@"batch_attempt"] = item[@"batch_attempt"] ?: @0;
        if (!batches[batch]) batches[batch] = [NSMutableArray array];
        [batches[batch] addObject:fact];
        // This dictionary is local to a single host sample. Never combine
        // evidence from a previous refresh with newly confirmed members.
        if ([batches[batch] count] == [item[@"batch_size"] unsignedIntegerValue]) {
            [ready addObjectsFromArray:batches[batch]];
        }
    }
    return ready;
}

static BOOL validRequest(id request) {
    if (![request isKindOfClass:NSDictionary.class] || !uuidString(request[@"nonce"]) ||
        ![request[@"created"] isKindOfClass:NSNumber.class] || ![request[@"keys"] isKindOfClass:NSArray.class] ||
        ![request[@"keys"] count]) return NO;
    for (id key in request[@"keys"]) if (!uuidString(key)) return NO;
    if (request[@"batches"]) {
        if (![request[@"batches"] isKindOfClass:NSDictionary.class]) return NO;
        NSMutableSet *remaining = [NSMutableSet setWithArray:request[@"keys"]];
        for (NSString *batch in request[@"batches"]) {
            NSArray *keys = request[@"batches"][batch];
            if (!uuidString(batch) || ![keys isKindOfClass:NSArray.class] || !keys.count) return NO;
            for (NSString *key in keys) {
                if (![remaining containsObject:key]) return NO;
                [remaining removeObject:key];
            }
        }
    }
    NSDictionary *attempts = request[@"batch_attempts"];
    if (attempts && ![attempts isKindOfClass:NSDictionary.class]) return NO;
    for (NSString *batch in attempts) {
        if (!request[@"batches"][batch] || !wholeNumber(attempts[batch], 0, LLONG_MAX)) return NO;
    }
    return YES;
}

static BOOL validStatuses(id statuses) {
    if (![statuses isKindOfClass:NSDictionary.class]) return NO;
    for (id key in statuses) {
        NSDictionary *status = statuses[key];
        if (!uuidString(key) || ![status isKindOfClass:NSDictionary.class] ||
            !wholeNumber(status[@"batch_attempt"] ?: @0, 0, LLONG_MAX) ||
            ![status[@"attempts"] isKindOfClass:NSNumber.class] ||
            ![status[@"at"] isKindOfClass:NSNumber.class] ||
            ![status[@"message"] isKindOfClass:NSString.class]) return NO;
    }
    return YES;
}

static BOOL validLedger(NSDictionary *data) {
    if (!validStatuses(data[@"jobs"]) || (data[@"batches"] && !validStatuses(data[@"batches"])) ||
        ![data[@"history"] isKindOfClass:NSArray.class] ||
        ![data[@"last_wake"] isKindOfClass:NSNumber.class] ||
        (data[@"pending"] && !validRequest(data[@"pending"]))) return NO;
    for (NSDictionary *item in data[@"history"]) {
        if (![item isKindOfClass:NSDictionary.class] || ![item[@"message"] isKindOfClass:NSString.class] ||
            ![item[@"at"] isKindOfClass:NSNumber.class] || ![item[@"count"] isKindOfClass:NSNumber.class]) return NO;
    }
    return YES;
}

static BOOL canAttempt(NSDictionary *status, NSInteger generation, NSTimeInterval now) {
    NSInteger previous = [status[@"batch_attempt"] integerValue];
    if (generation != previous) return generation > previous;
    NSInteger attempts = [status[@"attempts"] integerValue];
    if ([status[@"accepted"] isEqual:@YES] || attempts >= 3) return NO;
    return !attempts || now >= [status[@"at"] doubleValue] + (attempts == 1 ? 60 : 180);
}

@implementation CCWakeLedger {
    NSURL *_folder;
    NSURL *_url;
    NSMutableDictionary *_jobs;
    NSMutableDictionary *_batches;
}

- (instancetype)initWithFolder:(NSURL *)folder {
    if ((self = [super init])) {
        _folder = folder;
        _url = [folder URLByAppendingPathComponent:@"wake-state.json"];
        NSDictionary *data = privateObject(_url);
        if (!validLedger(data)) {
            if ([NSFileManager.defaultManager fileExistsAtPath:_url.path]) _problem = @"无法读取接续记录，已暂停自动接续";
            data = nil;
        }
        _jobs = [data[@"jobs"] mutableCopy] ?: [NSMutableDictionary dictionary];
        _batches = [data[@"batches"] mutableCopy] ?: [NSMutableDictionary dictionary];
        _history = data[@"history"] ?: @[];
        _pending = data[@"pending"];
        _lastWake = [data[@"last_wake"] doubleValue];
    }
    return self;
}

- (BOOL)save {
    if (_problem) return NO;
    NSMutableDictionary *data = [@{@"version":@1, @"jobs":_jobs, @"batches":_batches, @"history":_history,
        @"last_wake":@(_lastWake)} mutableCopy];
    if (_pending) data[@"pending"] = _pending;
    if (CCWriteObject(_url, data)) return YES;
    _problem = @"无法保存接续记录，请检查工作区后重启助手";
    return NO;
}

- (NSDictionary *)status:(NSString *)key { return _jobs[key]; }
- (NSDictionary *)batchStatus:(NSString *)batch { return batch ? _batches[batch.lowercaseString] : nil; }
- (NSDictionary *)statusForEntry:(NSDictionary *)entry {
    NSDictionary *status = [self batchStatus:entry[@"batch_id"]] ?: [self status:entry[@"key"]];
    if ([entry[@"batch_attempt"] integerValue] > [status[@"batch_attempt"] integerValue]) return nil;
    return status;
}

- (NSDictionary *)begin:(NSArray<NSString *> *)keys at:(NSTimeInterval)now {
    return [self begin:keys entries:@[] at:now];
}

- (NSDictionary *)begin:(NSArray<NSString *> *)keys entries:(NSArray<NSDictionary *> *)entries
                     at:(NSTimeInterval)now {
    if (_problem || _pending) return nil;
    // A member under backoff must not split a batch, and a changed manifest
    // must not circumvent the batch's own retry limit after a restart.
    NSMutableDictionary *groups = [NSMutableDictionary dictionary];
    NSMutableDictionary *attempts = [NSMutableDictionary dictionary], *generation = [NSMutableDictionary dictionary];
    for (NSDictionary *entry in entries) {
        NSString *batch = [entry[@"batch_id"] lowercaseString];
        if (!batch) continue;
        if (!groups[batch]) groups[batch] = [NSMutableArray array];
        [groups[batch] addObject:entry[@"key"]];
        attempts[batch] = entry[@"batch_attempt"] ?: @0;
        generation[entry[@"key"]] = attempts[batch];
    }
    NSMutableOrderedSet *ready = [NSMutableOrderedSet orderedSet];
    for (NSString *key in keys) {
        if (uuidString(key) && canAttempt(_jobs[key], [generation[key] integerValue], now)) [ready addObject:key];
    }
    for (NSString *batch in groups.allKeys) {
        NSArray *members = groups[batch];
        if (!canAttempt(_batches[batch], [attempts[batch] integerValue], now) ||
            ![[NSSet setWithArray:members] isSubsetOfSet:ready.set]) {
            [ready removeObjectsInArray:members];
            [groups removeObjectForKey:batch];
            [attempts removeObjectForKey:batch];
        }
    }
    if (!ready.count) return nil;
    NSDictionary *request = @{@"version":@1, @"created":@(now), @"nonce":NSUUID.UUID.UUIDString.lowercaseString,
                              @"keys":ready.array};
    NSMutableDictionary *lease = [request mutableCopy];
    if (groups.count) {
        lease[@"batches"] = groups;
        lease[@"batch_attempts"] = attempts;
    }
    _pending = lease;
    // Persist the in-flight lease first, so even a crash immediately after
    // LaunchServices accepts the request cannot trigger a second launch.
    if (![self save]) return nil;
    if (!CCWriteObject([_folder URLByAppendingPathComponent:@"wake-request.json"], request)) {
        [self fail:_pending[@"nonce"] reason:@"无法写入接续请求" at:now];
        return nil;
    }
    return request;
}

- (void)record:(NSArray *)keys accepted:(BOOL)accepted message:(NSString *)message at:(NSTimeInterval)now {
    if (!keys.count) return;
    if (accepted) _lastWake = now;
    for (NSString *key in keys) {
        NSInteger attempts = [_jobs[key][@"attempts"] integerValue] + 1;
        _jobs[key] = @{@"at":@(now), @"accepted":accepted ? @YES : @NO, @"attempts":@(attempts), @"message":message};
    }
    NSMutableArray *history = [_history mutableCopy];
    [history insertObject:@{@"at":@(now), @"message":message, @"count":@(keys.count)} atIndex:0];
    _history = [history subarrayWithRange:NSMakeRange(0, MIN(history.count, 12))];
}

- (void)finish:(NSArray *)received failure:(NSString *)reason at:(NSTimeInterval)now {
    // Independent jobs and groups can be acknowledged separately. A partial
    // group ACK leaves its entire lease unaccepted until the next valid poll.
    NSMutableOrderedSet *confirmed = [NSMutableOrderedSet orderedSetWithArray:received];
    for (NSString *batch in _pending[@"batches"]) {
        NSArray *members = _pending[@"batches"][batch];
        BOOL accepted = [[NSSet setWithArray:members] isSubsetOfSet:confirmed.set];
        if (!accepted) [confirmed removeObjectsInArray:members];
        NSInteger generation = [_pending[@"batch_attempts"][batch] integerValue];
        NSInteger attempts = [_batches[batch][@"batch_attempt"] integerValue] == generation ?
            [_batches[batch][@"attempts"] integerValue] : 0;
        _batches[batch] = @{@"at":@(now), @"accepted":accepted ? @YES : @NO,
            @"attempts":@(attempts + 1), @"batch_attempt":@(generation),
            @"message":accepted ? @"桌面端已接收" : reason};
    }
    NSMutableArray *missing = [_pending[@"keys"] mutableCopy];
    [missing removeObjectsInArray:confirmed.array];
    [self record:confirmed.array accepted:YES message:@"桌面端已接收" at:now];
    [self record:missing accepted:NO message:reason at:now];
    for (NSString *batch in _pending[@"batches"]) {
        for (NSString *key in _pending[@"batches"][batch]) _jobs[key] = _batches[batch];
    }
    _pending = nil;
    // Keep receipts across restarts without making the helper a permanent job database.
    for (NSMutableDictionary *records in @[_jobs, _batches]) {
        for (NSString *key in records.allKeys) {
            if (now - [records[key][@"at"] doubleValue] > 90 * 86400) [records removeObjectForKey:key];
        }
    }
    [self save];
}

- (void)fail:(NSString *)nonce reason:(NSString *)reason at:(NSTimeInterval)now {
    if ([_pending[@"nonce"] isEqual:nonce]) [self finish:@[] failure:reason at:now];
}

- (void)checkAt:(NSTimeInterval)now {
    if (!_pending || _problem) return;
    NSDictionary *ack = privateObject([_folder URLByAppendingPathComponent:@"wake-ack.json"]);
    NSTimeInterval created = [_pending[@"created"] doubleValue];
    if ([_pending[@"nonce"] isEqual:ack[@"nonce"]] && [ack[@"received"] isKindOfClass:NSNumber.class] &&
        [ack[@"received"] doubleValue] >= created - 5 && [ack[@"received"] doubleValue] <= now + 5) {
        NSArray *keys = ack[@"keys"] ?: (_pending[@"batches"] ? nil : _pending[@"keys"]);
        if ([keys isKindOfClass:NSArray.class]) {
            NSMutableOrderedSet *confirmed = [NSMutableOrderedSet orderedSet];
            for (NSString *key in keys) {
                if ([_pending[@"keys"] containsObject:key]) [confirmed addObject:key];
            }
            if (confirmed.count || !keys.count) {
                [self finish:confirmed.array failure:@"桌面端未确认该作业" at:[ack[@"received"] doubleValue]];
                return;
            }
        }
    }
    if (now - created >= 90 || created > now + 5) {
        // Long batch reads can legitimately outlive the normal handshake.
        // A heartbeat is never itself an ACK or evidence of job completion.
        if (_pending[@"batches"] && now - created >= 90 && now - created < 30 * 60) {
            NSDictionary *busy = privateObject([_folder URLByAppendingPathComponent:@"wake-busy.json"]);
            if ([_pending[@"nonce"] isEqual:busy[@"nonce"]] &&
                [busy[@"updated"] isKindOfClass:NSNumber.class] &&
                CFGetTypeID((__bridge CFTypeRef)busy[@"updated"]) != CFBooleanGetTypeID()) {
                NSTimeInterval updated = [busy[@"updated"] doubleValue];
                if (updated >= created && updated <= now + 5 && now - updated <= 45) return;
            }
        }
        [self finish:@[] failure:@"桌面端未确认接收" at:now];
    }
}

- (void)resetFailures {
    if (_pending || _problem) return;
    for (NSMutableDictionary *records in @[_jobs, _batches]) {
        for (NSString *key in records.allKeys) {
            if (![records[key][@"accepted"] isEqual:@YES]) [records removeObjectForKey:key];
        }
    }
    [self save];
}
@end
