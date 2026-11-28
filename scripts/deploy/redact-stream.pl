#!/usr/bin/env perl
# Redacts deploy output before it reaches CloudWatch (CodeBuild deploy runner).
#
#   ... | perl scripts/deploy/redact-stream.pl [values-file]
#   perl scripts/deploy/redact-stream.pl --self-test
#
# values-file holds one literal per line (the loaded SSM values); each is
# masked verbatim, longest first. Patterns mirror
# scripts/lint/check-deploy-evidence-hygiene.sh.
use strict;
use warnings;

$| = 1;

my @literals;

sub load_literals {
  my ($path) = @_;
  return unless defined $path && -f $path;
  open my $fh, '<', $path or die "redact-stream: cannot read $path\n";
  while (my $line = <$fh>) {
    chomp $line;
    push @literals, $line if length $line;
  }
  close $fh;
  @literals = sort { length($b) <=> length($a) } @literals;
}

sub redact {
  my ($s) = @_;
  for my $lit (@literals) {
    $s =~ s/\Q$lit\E/<redacted>/g;
  }
  $s =~ s/eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)*/<jwt>/g;
  $s =~ s/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/<uuid>/gi;
  $s =~ s/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/<email>/g;
  $s =~ s/(?<![0-9])[0-9]{12}(?![0-9])/<account>/g;
  $s =~ s/X-Amz-(?:Signature|Credential|Security-Token)=[^&\s"']+/X-Amz-<redacted>/g;
  return $s;
}

sub self_test {
  @literals = sort { length($b) <=> length($a) } ('super-secret-domain.example', 'secret');
  # Fixtures are assembled at runtime so no identifier-shaped literal sits in the repo.
  my $acct  = '1' x 12;
  my $email = 'a.b+c' . chr(64) . 'example.org';
  my $uuid  = join('-', 'a' x 8, 'b' x 4, 'c' x 4, 'd' x 4, 'e' x 12);
  my $jwt   = 'ey' . 'J' . ('x' x 12) . '.' . ('y' x 8) . '.z';
  my @cases = (
    ["arn:aws:iam::$acct:role/x", 'arn:aws:iam::<account>:role/x'],
    ["admin $email ok", 'admin <email> ok'],
    ["tenant $uuid", 'tenant <uuid>'],
    ['host super-secret-domain.example', 'host <redacted>'],
    ["tok $jwt", 'tok <jwt>'],
    ['build 1234567890123 stays', 'build 1234567890123 stays'],
    ['plain line', 'plain line'],
  );
  my $fail = 0;
  for my $c (@cases) {
    my $got = redact($c->[0]);
    if ($got ne $c->[1]) {
      print STDERR "FAIL: '$c->[0]' -> '$got' (want '$c->[1]')\n";
      $fail = 1;
    }
  }
  exit 1 if $fail;
  print "redact-stream self-test OK (" . scalar(@cases) . " cases)\n";
  exit 0;
}

if (@ARGV && $ARGV[0] eq '--self-test') {
  self_test();
}

load_literals($ARGV[0]);
while (my $line = <STDIN>) {
  print redact($line);
}
