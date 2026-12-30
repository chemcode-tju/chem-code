#import <Foundation/Foundation.h>

// One snapshot per workspace. An entry is scoped to a host, SSH alias and account.
NSDictionary *CCReadObject(NSURL *url);
BOOL CCWriteObject(NSURL *url, NSDictionary *value);
NSDictionary<NSString *, NSString *> *CCMonitorHosts(NSURL *workspace);
BOOL CCValidRecord(id record, NSString *alias);
NSDictionary *CCObserved(NSDictionary *previous, NSString *alias, NSDictionary *sample, NSTimeInterval now);
NSString *CCJobLabel(NSString *state);
NSString *CCDisplay(NSString *value, NSUInteger maximum);
NSString *CCCounts(NSDictionary *record);
BOOL CCStale(NSDictionary *record, NSInteger interval, NSTimeInterval now);

// Only the private desktop knows which receipts belong to an enabled project.
NSArray<NSDictionary *> *CCWakeEntries(NSURL *folder, NSTimeInterval now, NSString **error);
NSArray<NSDictionary *> *CCConfirmed(NSArray *entries, NSString *host, NSString *alias, NSDictionary *row,
                                     NSArray *currentAccounting, NSTimeInterval now);

// One unacknowledged launch per workspace. Delivery here means the desktop
// accepted a request, not that a model ran or a scientific step succeeded.
@interface CCWakeLedger : NSObject
@property(nonatomic, readonly) NSDictionary *pending;
@property(nonatomic, readonly) NSArray *history;
@property(nonatomic, readonly) NSTimeInterval lastWake;
@property(nonatomic, readonly) NSString *problem;
- (instancetype)initWithFolder:(NSURL *)folder;
- (NSDictionary *)status:(NSString *)key;
- (NSDictionary *)batchStatus:(NSString *)batch;
- (NSDictionary *)statusForEntry:(NSDictionary *)entry;
- (NSDictionary *)begin:(NSArray<NSString *> *)keys at:(NSTimeInterval)now;
- (NSDictionary *)begin:(NSArray<NSString *> *)keys entries:(NSArray<NSDictionary *> *)entries
                     at:(NSTimeInterval)now;
- (void)fail:(NSString *)nonce reason:(NSString *)reason at:(NSTimeInterval)now;
- (void)checkAt:(NSTimeInterval)now;
- (void)resetFailures;
@end
